import { test, expect, describe } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  readConfig, evaluate, formatPayload, gather, probeDb, probeDbWithRetry, dbUnreachableAlert, run, dbConnLeakThreshold,
  alertRegion, alertFingerprint,
  markCordonsAnnounced, decideDeliveries, BACKUP_STALE_MIN, cpRootDiskAlerts, VOL_FENCED_CRIT_MIN, guestDiskReason,
  type Metrics, type Config,
} from './alert-cron';
import { controlPlaneDbConnections } from '../src/db/poolSize';
import { dbCapacityCheck } from '../src/dbCapacityAlert';

const cfg: Config = {
  stuckProvisioningMin: 3, stuckStoppingMin: 2, hostSilentMin: 3, queueBacklogMin: 2,
  failedWindowMin: 5, failedCountThreshold: 5, diskFullPct: 90, recurringFailureCount: 20,
  denialWindowMin: 10, denialCountThreshold: 1,
  ramAllocRatio: 0.8, boxCpu: 16, boxRamMb: 65536, boxDiskGb: 100, guestDiskFullPct: 95, guestDiskFullMin: 10, fleetSlotsWarn: 12, fleetSlotsCrit: 4, fleetBreachTicks: 3, fleetCheckEnabled: true, webhookUrl: '',
  volApi: { windowMin: 10, s3ErrPct: 5, s3MinRequests: 20, s3P95Ms: 2000, s3MinLatency: 20, sfsFailPct: 5, sfsBusyPct: 10, sfsMinCalls: 20 },
  sharedfsKvCommitMs: 100, sharedfsKvGrvMs: 50,
  buildWindowMin: 30, buildFailThreshold: 1,
  billingCeilingWarnPct: 80, billingCeilingCritPct: 100,
  billingUnsettledWarnSec: 900,
  dbConnLeakAt: 34, dbVcpus: { global: 1 }, billingUnsettledCritSec: 3600,
  spendGateStaleSec: 900,
  usageExportLagSec: 6 * 3600, usageExportNoRetentionDays: 30, usageExportDedupHours: 768,
  volUnflushedMin: 15, volMergeBacklogMin: 30, volSweepStaleHours: 36, casSweepStaleHours: 48,
  volSaveErrorMin: 15, volSaveStalledMin: 10, volSaveStalledBytes: 1048576, guestUnreachableMisses: 3, guestUnreachableCheckEnabled: true,
  volRpoTargetS: 60, volRpoPageX: 5,
  inferenceCheckEnabled: true, inferenceWindowMin: 10, inferenceUnservedMin: 3,
  runnerQueueStuckMin: 15, runnerSpawnWindowMin: 15, runnerSpawnFailCount: 5, runnerVmMaxHours: 13, runnerVmAfterJobMin: 30,
  runnerWebhookSilentCheckEnabled: true, runnerWebhookSilentMin: 60, runnerWebhookMinDeliveries: 20, runnerQueueP90Sec: 300, runnerQueueP90WindowMin: 15,
};
const zero: Metrics = { stuckProvisioning: 0, stuckStopping: 0, silentHosts: 0, readyHosts: 0, unreachableReadyHosts: 0, queueBacklog: 0, queueStalled: 0, failedCommands: 0, fullHosts: 0, hostErrorSpike: 0, cordonedOrDiskCrit: 0, recurringFailure: 0, userFacingDenials: 0, fleetSlots: Number.POSITIVE_INFINITY, failedBuilds: 0, buildsWithoutHost: 0, staleBackups: 0 };

describe('evaluate', () => {
  test('all-clear → no alerts', () => {
    expect(evaluate(zero, cfg)).toHaveLength(0);
  });

  // cas.gc.behind is judged at the end of a run, so only this sees the runs stopping.
  test('no finished CAS sweep for two days warns, naming the timer', () => {
    const at = (h: number) => evaluate({ ...zero, casSweepStaleSec: h * 3600 } as Metrics, cfg).filter((a) => a.key === 'cas_sweep_stale');
    expect(at(0)).toHaveLength(0); // no report yet, or one just written
    expect(at(25)).toHaveLength(0); // a healthy day: one run, 12 h cap
    expect(at(48)).toHaveLength(0);
    const [a] = at(49);
    expect(a!.severity).toBe('warning');
    expect(a!.count).toBe(49);
    expect(a!.message).toContain('platinum-cas-gc.timer');
  });

  // Prod runs max_slot_wal_keep_size = -1: a stalled logical slot fills the disk.
  test('WAL held by a logical slot warns at 2 GB and pages at 5 GB', () => {
    const at = (mb: number) => evaluate({ ...zero, walSlotRetainedMb: mb } as Metrics, cfg).filter((a) => a.key === 'wal_slot_retention');
    expect(at(12)).toHaveLength(0);              // pt_us_east's steady state on 2026-10-16
    expect(at(2047)).toHaveLength(0);
    expect(at(2048).map((a) => a.severity)).toEqual(['warning']);
    expect(at(5120).map((a) => a.severity)).toEqual(['critical']);
    expect(at(6000)[0].message).toContain('pg_drop_replication_slot');
  });
  test('a logical slot with no consumer warns at 10 min and pages at 60', () => {
    const at = (min: number) => evaluate({ ...zero, walSlotInactiveMin: min } as Metrics, cfg).filter((a) => a.key === 'wal_slot_inactive');
    expect(at(0)).toHaveLength(0);
    expect(at(9)).toHaveLength(0);
    expect(at(10).map((a) => a.severity)).toEqual(['warning']);
    expect(at(60).map((a) => a.severity)).toEqual(['critical']);
  });

  test('stuck provisioning is critical', () => {
    const a = evaluate({ ...zero, stuckProvisioning: 2 }, cfg);
    expect(a).toHaveLength(1);
    expect(a[0].key).toBe('stuck_provisioning');
    expect(a[0].severity).toBe('critical');
    expect(a[0].message).toContain('2 sandbox');
  });

  test('silent host is critical', () => {
    const a = evaluate({ ...zero, silentHosts: 1 }, cfg);
    expect(a[0].key).toBe('host_silent');
    expect(a[0].severity).toBe('critical');
  });

  test('queue backlog & disk are warnings', () => {
    expect(evaluate({ ...zero, queueStalled: 1, queueBacklog: 4 }, cfg)[0].severity).toBe('warning');
    expect(evaluate({ ...zero, fullHosts: 1 }, cfg)[0].severity).toBe('warning');
  });

  // THE 2026-09-24 17:31 PAGE. Four hosts, every one heartbeating every 3-24 s,
  // each holding exactly its 4-in-flight sandbox.archive cap, completing
  // 5/13/10/15/16/17 archives per 5 min with ZERO failures — and the queue still
  // deepened because the enqueue rate (30 per 5 min) outran a cap that exists on
  // purpose. The old `queueBacklog > 0` paged on every bit of it.
  //
  // Measured against prod while writing this: the old predicate returned 19, the
  // new one 0, and a control that pretends no host has claimed anything still
  // returned 19 — so the wedge it was written for is still caught.
  test('a THROTTLED queue does not page: depth alone is not a fault', () => {
    // Deep, and every host is still claiming work.
    expect(evaluate({ ...zero, queueBacklog: 19, queueStalled: 0 }, cfg)).toHaveLength(0);
  });

  test('a WEDGED queue still pages: up, but claiming nothing', () => {
    const a = evaluate({ ...zero, queueBacklog: 19, queueStalled: 19 }, cfg);
    expect(a).toHaveLength(1);
    expect(a[0].key).toBe('queue_backlog');
    expect(a[0].count).toBe(19);          // the STALLED count is what pages
    expect(a[0].message).toContain('19'); // and the total backlog rides along
  });

  // 2026-09-26: every host claimed its work (queueStalled 0) and finished none.
  test('a host that claims heavy work but finishes none pages critical', () => {
    const a = evaluate({ ...zero, heavyStalledHosts: 5 }, cfg);
    expect(a.map((x) => [x.key, x.severity, x.count])).toEqual([['heavy_ops_wedged', 'critical', 5]]);
  });

  test('builds that no host takes for minutes page critical', () => {
    const a = evaluate({ ...zero, buildsWithoutHost: 2 }, cfg);
    expect(a.map((x) => [x.key, x.severity, x.count])).toEqual([['builds_without_host', 'critical', 2]]);
  });

  test('the count that pages is the stalled one, never the raw depth', () => {
    // One orphaned command inside a large healthy backlog: page on the 1, and
    // do not let the 500 inflate the severity signal an operator reads first.
    const a = evaluate({ ...zero, queueBacklog: 500, queueStalled: 1 }, cfg);
    expect(a).toHaveLength(1);
    expect(a[0].count).toBe(1);
  });

  // THE DRIFT, measured on prod 2026-09-24. alert-cron carried its own
  // ramAllocRatio "mirroring" overcommit.ram_alloc_ratio. The API had been moved
  // to 0.95; the mirror still said 0.8. Every host allocated between 302 and 358
  // GiB therefore read as FULL here and placeable to scheduler.ts, so fleetSlots
  // reported 0 and paged "add a host NOW" during an hour that created 51
  // sandboxes and refused 3. Patched, the same instant read 12.
  //
  // A value test cannot catch this — 0.8 is a perfectly good number, it is just
  // not the one placement uses. What must hold is that the query reads the SAME
  // ROW scheduler.ts places against, so this guards the source rather than the
  // arithmetic. Comments are stripped first so the rationale above cannot
  // satisfy the assertion it exists to enforce.
  test('fleetSlots reads the scheduler\'s own RAM ratio, not a local mirror', () => {
    const src = readFileSync(new URL('./alert-cron.ts', import.meta.url), 'utf8')
      .replace(/^\s*\/\/.*$/gm, '');
    const q = src.slice(src.indexOf("['fleetSlots'"), src.indexOf("['hostErrorSpike'"));
    expect(q).toContain('overcommit.ram_alloc_ratio');
    expect(q).toContain('app_config');
    // And it must still degrade to the cfg value when the row is absent, rather
    // than multiplying by NULL and reporting 0 slots on every host.
    expect(q).toContain('COALESCE');
  });

  // 2026-10-28: fleetSlots counted 4 GiB RAM slots, so a fleet with room for
  // forty 4 GiB sandboxes and for no 16 vCPU / 64 GB / 100 GB box at all read
  // healthy while every new PTXP window got a capacity 503. It counts whole
  // boxes now: the fewest any of CPU (at the scheduler's own CPU ratio), RAM
  // and disk allocation can still take.
  test('fleetSlots counts whole boxes by CPU, RAM and disk, at the scheduler\'s ratios', () => {
    const src = readFileSync(new URL('./alert-cron.ts', import.meta.url), 'utf8')
      .replace(/^\s*\/\/.*$/gm, '');
    const q = src.slice(src.indexOf("['fleetSlots'"), src.indexOf("['hostErrorSpike'"));
    expect(q).toContain('LEAST(');
    expect(q).toContain('overcommit.cpu_alloc_ratio');
    expect(q).toContain('cfg.boxCpu');
    expect(q).toContain('cfg.boxRamMb');
    expect(q).toContain('disk_total_gb - disk_allocated_gb');
    expect(q).toContain('cfg.boxDiskGb');
    const d = readConfig({});
    expect([d.boxCpu, d.boxRamMb, d.boxDiskGb]).toEqual([16, 65536, 100]);
    expect(d.fleetSlotsCrit).toBeLessThan(d.fleetSlotsWarn);
  });

  test('the fleet-capacity page names the box it counts in', () => {
    const a = evaluate({ ...zero, fleetSlots: 0 } as any, { ...cfg, fleetSlotsWarn: 3, fleetSlotsCrit: 1 });
    expect(a[0].key).toBe('fleet_capacity_low');
    expect(a[0].severity).toBe('critical');
    expect(a[0].message).toContain('16 vCPU/64 GB/100 GB');
  });

  test('guest_disk_full warns once a box has stayed full past the window, and names it', () => {
    expect(evaluate({ ...zero, guestDiskFull: 0 } as any, cfg)).toHaveLength(0);
    const a = evaluate({ ...zero, guestDiskFull: 2 } as any, cfg, Number.MAX_SAFE_INTEGER, '', '', '', '', 'sbx_a 97% of 500 GB, sbx_b 96% of 100 GB');
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ key: 'guest_disk_full', severity: 'warning', count: 2 });
    expect(a[0].message).toContain('sbx_a 97% of 500 GB');
    expect(a[0].message).toContain('>=95%');
    expect(a[0].message).toContain('10m');
  });

  // us-east, 2026-10-02: app_config is a GLOBAL table, read-only on a regional
  // database, so every state write the cron made there failed with 42501 once
  // the US cron read its own database. Its state is per-region: region_state.
  test('alert-cron never writes app_config; its own state lives in region_state', () => {
    const src = readFileSync(new URL('./alert-cron.ts', import.meta.url), 'utf8')
      .replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
    expect(src).not.toMatch(/INSERT\s+INTO\s+app_config/i);
    expect(src).not.toMatch(/UPDATE\s+app_config\b/i);
    expect(src).not.toMatch(/DELETE\s+FROM\s+app_config/i);
    for (const key of ['alert.fleet_breach_streak', 'alert.build_failed_watermark', 'alert.disk_anchor', 'alert.last_delivered']) {
      expect(src).not.toMatch(new RegExp(`FROM\\s+app_config\\s+WHERE\\s+key\\s*=\\s*'${key.replace(/\./g, '\\.')}'`));
    }
  });

  test('failed_commands only fires at/above the threshold', () => {
    expect(evaluate({ ...zero, failedCommands: 4 }, cfg)).toHaveLength(0); // below 5
    expect(evaluate({ ...zero, failedCommands: 5 }, cfg)).toHaveLength(1); // at 5
  });

  test('multiple breaches all surface', () => {
    const a = evaluate({ stuckProvisioning: 1, silentHosts: 2, queueBacklog: 3, queueStalled: 3, failedCommands: 9, fullHosts: 1, hostErrorSpike: 0, cordonedOrDiskCrit: 0 }, cfg);
    expect(a.map(x => x.key).sort()).toEqual(
      ['failed_commands', 'host_disk', 'host_silent', 'queue_backlog', 'stuck_provisioning']);
  });

  // The 2026-07-21 archive storm: one host emitted 362 error events over 90 min
  // and was invisible. These two would have paged within a minute.
  test('per-host error spike fires critical at/above 8 (not below)', () => {
    expect(evaluate({ ...zero, hostErrorSpike: 7 }, cfg)).toHaveLength(0);
    const a = evaluate({ ...zero, hostErrorSpike: 8 }, cfg);
    expect(a).toHaveLength(1);
    expect(a[0].key).toBe('host_error_spike');
    expect(a[0].severity).toBe('critical');
  });

  test('cordoned / disk-critical host is critical', () => {
    const a = evaluate({ ...zero, cordonedOrDiskCrit: 1 }, cfg);
    expect(a[0].key).toBe('host_cordoned');
    expect(a[0].severity).toBe('critical');
  });

  // 2026-07-28: fleet placement capacity walked to zero and 71 customers were
  // refused with no earlier page. 2026-07-29: the per-host version of this
  // check cried wolf on a HEALTHY fleet — template locality deliberately packs
  // one host toward the reserve while another sat at 38% with 39 free slots.
  // Fleet SLOTS is the number that actually precedes refusals.
  test('fleet slots below warn threshold warns BEFORE anyone is refused', () => {
    const a = evaluate({ ...zero, fleetSlots: cfg.fleetSlotsWarn - 1 }, cfg);
    expect(a).toHaveLength(1);
    expect(a[0].key).toBe('fleet_capacity_low');
    expect(a[0].severity).toBe('warning');
  });

  test('fleet slots below crit threshold is critical', () => {
    const a = evaluate({ ...zero, fleetSlots: cfg.fleetSlotsCrit - 1 }, cfg);
    expect(a).toHaveLength(1);
    expect(a[0].key).toBe('fleet_capacity_low');
    expect(a[0].severity).toBe('critical');
  });

  test('one packed host with fleet headroom elsewhere stays SILENT (2026-07-29 wolf-cry)', () => {
    // 39 slots free on the other host — exactly the scenario the old per-host
    // check paged on. Healthy fleet: no alert.
    expect(evaluate({ ...zero, fleetSlots: 39 }, cfg)).toHaveLength(0);
  });

  test('at the warn threshold exactly stays silent (strict less-than)', () => {
    expect(evaluate({ ...zero, fleetSlots: cfg.fleetSlotsWarn }, cfg)).toHaveLength(0);
  });

  test('a FAILED fleet-slots check (Infinity default) never fires a false capacity alert', () => {
    expect(evaluate({ ...zero, fleetSlots: Number.POSITIVE_INFINITY }, cfg)).toHaveLength(0);
  });

  // 2026-07-29, twenty minutes after the fleet-slots check shipped: the
  // ephemeral-sandbox sawtooth dipped 35 → 11 → 31 slots and the dip paged.
  // A real exhaustion PERSISTS (07-28 stayed depleted for hours) — the breach
  // must survive consecutive ticks before it is worth a human's attention.
  test('a 1-tick dip below warn stays SILENT (the 07-29 sawtooth)', () => {
    expect(evaluate({ ...zero, fleetSlots: cfg.fleetSlotsWarn - 1 }, cfg, 1)).toHaveLength(0);
    expect(evaluate({ ...zero, fleetSlots: cfg.fleetSlotsWarn - 1 }, cfg, 2)).toHaveLength(0);
  });

  test('a breach persisting fleetBreachTicks ticks fires', () => {
    const a = evaluate({ ...zero, fleetSlots: cfg.fleetSlotsWarn - 1 }, cfg, cfg.fleetBreachTicks);
    expect(a).toHaveLength(1);
    expect(a[0].severity).toBe('warning');
  });

  test('critical tier is persistence-gated too (user_denied covers instant exhaustion)', () => {
    expect(evaluate({ ...zero, fleetSlots: cfg.fleetSlotsCrit - 1 }, cfg, 2)).toHaveLength(0);
    expect(evaluate({ ...zero, fleetSlots: cfg.fleetSlotsCrit - 1 }, cfg, 3)[0].severity).toBe('critical');
  });

  test('dev/staging (fleetCheckEnabled=false) never pages capacity — toy fleets read 0 slots', () => {
    const devCfg = { ...cfg, fleetCheckEnabled: false };
    expect(evaluate({ ...zero, fleetSlots: 0 }, devCfg, 99)).toHaveLength(0);
  });

  test('readConfig enables the fleet check only for production env', () => {
    expect(readConfig({ PT_ENV: 'production' }).fleetCheckEnabled).toBe(true);
    expect(readConfig({ PT_ENV: 'staging' }).fleetCheckEnabled).toBe(false);
    expect(readConfig({}).fleetCheckEnabled).toBe(false);
    expect(readConfig({ PT_ALERT_FLEET_FORCE: '1' }).fleetCheckEnabled).toBe(true);
  });

  test('a SINGLE refused user request is critical', () => {
    const a = evaluate({ ...zero, userFacingDenials: 1 }, cfg);
    expect(a).toHaveLength(1);
    expect(a[0].key).toBe('user_denied');
    expect(a[0].severity).toBe('critical');
  });

  test('the real incident count (2) fires — a count-of-5 threshold would not have', () => {
    expect(evaluate({ ...zero, userFacingDenials: 2 }, cfg)).toHaveLength(1);
  });

  test('zero denials stays silent', () => {
    expect(evaluate({ ...zero, userFacingDenials: 0 }, cfg)).toHaveLength(0);
  });

  test('denials fire even when every infrastructure metric is healthy', () => {
    // The whole point: hosts idle, queues empty, disk fine — and users still
    // being turned away. Nothing else in this file would have said a word.
    const a = evaluate({ ...zero, userFacingDenials: 2 }, cfg);
    expect(a.map(x => x.key)).toEqual(['user_denied']);
    expect(a[0].message).toContain('REFUSED');
  });

  // ── 2026-08-12: the platform destroyed recoverable customer data, silently ──
  //
  // The reconciler deleted sbx_01KZP370WDB8DGYNAQM1B875VR at 09:31:34 while it
  // held a completed 4.87 GB backup. Every check in this file stayed green,
  // because nothing was unhealthy — the platform was working exactly as written.
  // A customer told us thirty hours later.
  describe('restorable data destroyed by the platform', () => {
    test('ONE occurrence pages — this is not a threshold situation', () => {
      // Six occurrences in the twelve days the ledger has existed, and the
      // incident that prompted this was a single sandbox. Any "2 or more"
      // version of this check would have stayed silent for it.
      expect(evaluate({ ...zero, restorableDestroyed: 0 }, cfg)).toHaveLength(0);
      const a = evaluate({ ...zero, restorableDestroyed: 1 }, cfg);
      expect(a.map(x => x.key)).toEqual(['restorable_destroyed']);
      expect(a[0].severity).toBe('critical');
      expect(a[0].count).toBe(1);
    });

    test('the message states exactly what was measured, and the deadline', () => {
      // This repo's recurring alert defect is a page that measures something
      // ADJACENT to what it names, leaving the reader to go and find out what
      // actually happened. Everything needed to act is in the text: how many,
      // which sandbox and org, the recorded cause, that a completed backup
      // existed, how to put it back, and when that stops being possible.
      const detail = 'sbx_01KZP370WDB8DGYNAQM1B875VR (org_01KVE121TXMT2H3JW4RAETZ3FV, reconcile: stuck starting, guest dead)';
      const m = evaluate({ ...zero, restorableDestroyed: 1 }, cfg, Number.MAX_SAFE_INTEGER, '', detail)[0].message;
      expect(m, 'how many').toContain('1 sandbox(es)');
      expect(m, 'that WE did it, not a user').toContain('DESTROYED BY THE PLATFORM');
      expect(m, 'that a completed backup existed').toContain('COMPLETED backup');
      expect(m, 'which sandbox').toContain('sbx_01KZP370WDB8DGYNAQM1B875VR');
      expect(m, 'which org').toContain('org_01KVE121TXMT2H3JW4RAETZ3FV');
      expect(m, 'the recorded cause').toContain('reconcile: stuck starting, guest dead');
      expect(m, 'how to undo it').toContain('/restore-from-backup');
      expect(m, 'that recovery expires').toContain('90 days');
    });

    test('with no detail the page still says what happened', () => {
      // The detail query is a separate check and can degrade on its own; the
      // count must never page as a bare number with no explanation.
      const m = evaluate({ ...zero, restorableDestroyed: 2 }, cfg)[0].message;
      expect(m).toContain('2 sandbox(es)');
      expect(m).toContain('detail unavailable');
    });

    test('it fires with every other metric healthy', () => {
      // The reason it exists. Hosts fine, queues empty, disk fine — and we just
      // deleted a customer's restorable sandbox.
      expect(evaluate({ ...zero, restorableDestroyed: 1 }, cfg).map(x => x.key))
        .toEqual(['restorable_destroyed']);
    });

    test('a second occurrence is WORSE and re-pages; the same one does not', () => {
      // The re-notify gate is what keeps a one-per-hour reminder from becoming a
      // two-minute drumbeat, and what makes a NEW destruction news immediately.
      const first = evaluate({ ...zero, restorableDestroyed: 1 }, cfg);
      const s1 = decideDeliveries(first, {}, 1_000_000);
      expect(s1.send.map(a => a.key)).toEqual(['restorable_destroyed']);
      const same = decideDeliveries(first, s1.next, 1_060_000);
      expect(same.send, 'the same destruction is not new information').toEqual([]);
      const more = decideDeliveries(evaluate({ ...zero, restorableDestroyed: 2 }, cfg), s1.next, 1_120_000);
      expect(more.send.map(a => a.key), 'a second sandbox destroyed IS').toEqual(['restorable_destroyed']);
    });
  });
});

describe('formatPayload', () => {
  test('worst severity wins and text lists messages', () => {
    const alerts = evaluate({ ...zero, silentHosts: 1, queueBacklog: 2, queueStalled: 2 }, cfg);
    const p = formatPayload(alerts, 'cp-1', '2026-07-11T00:00:00Z');
    expect(p.severity).toBe('critical'); // silent host outranks the warning
    expect(p.host).toBe('cp-1');
    expect(p.alerts).toHaveLength(2);
    expect(p.text).toContain('critical');
    expect(p.text).toContain('host(s) silent');
  });

  test('warning-only stays warning', () => {
    const p = formatPayload(evaluate({ ...zero, queueBacklog: 3, queueStalled: 3 }, cfg), 'cp', 'now');
    expect(p.severity).toBe('warning');
  });
});

// ── Which region is paging (2026-10-02) ─────────────────────────────────────
// Every region runs this cron against its own database and all of them page the
// same channel. The us-east unit loaded only /etc/platinum.env, so it read the
// EU database and nothing watched us-east; and nothing in an alert said which
// fleet it was about.
describe('alert region', () => {
  test('a regional control plane is labelled with its region, not home', () => {
    expect(alertRegion({ PT_REGION: 'us-east', PT_HOME_REGION: 'eu-west' })).toEqual({ region: 'us-east', home: false });
    expect(alertRegion({ PT_REGION: 'eu-west', PT_HOME_REGION: 'eu-west' })).toEqual({ region: 'eu-west', home: true });
    expect(alertRegion({ PT_REGION: 'eu-west' })).toEqual({ region: 'eu-west', home: true });
    expect(alertRegion({})).toEqual({ region: null, home: true });
  });

  test('the payload names the region; without one it is unchanged', () => {
    const alerts = evaluate({ ...zero, silentHosts: 1 }, cfg);
    const us = formatPayload(alerts, 'cp', 'now', 'us-east');
    expect(us.text.startsWith('🚨 Platinum us-east critical alert (1): ')).toBe(true);
    expect(us.region).toBe('us-east');
    const plain = formatPayload(alerts, 'cp', 'now');
    expect(plain.text.startsWith('🚨 Platinum critical alert (1): ')).toBe(true);
    expect('region' in plain).toBe(false);
  });

  test('a non-home region gets its own Better Stack fingerprint; home keeps the old one', () => {
    const [a] = evaluate({ ...zero, silentHosts: 1 }, cfg);
    expect(alertFingerprint(a, { region: 'us-east', home: false })).toBe(`[alert:${a.key}@us-east] ${a.message}`);
    expect(alertFingerprint(a, { region: 'eu-west', home: true })).toBe(`[alert:${a.key}] ${a.message}`);
    expect(alertFingerprint(a, { region: null, home: true })).toBe(`[alert:${a.key}] ${a.message}`);
  });

  test('the unit reads node.env after the lane profile, so a regional CP watches its own database', () => {
    const unit = readFileSync(join(import.meta.dir, '../../../infra/systemd/platinum-alert-cron.service'), 'utf8');
    const files = [...unit.matchAll(/^EnvironmentFile=(.+)$/gm)].map((m) => m[1]);
    expect(files).toEqual(['-/etc/platinum.env', '-/etc/platinum/node.env', '-/etc/platinum/alert.env']);
    const bundle = readFileSync(join(import.meta.dir, '../../../infra/deploy-bundle.sh'), 'utf8');
    expect(bundle).toContain('/opt/platinum/infra/systemd/platinum-alert-cron.service');
    expect(bundle).toContain('systemctl enable --now platinum-alert-cron.timer');
  });

  test('the failure alerts read PT_ONFAILURE_URL from the lane profile, and nothing blanks it', () => {
    // The Slack URL lives only in /etc/platinum.env. These units loaded alert.env
    // and host.env alone, so a dead alert-cron or cas-gc run alerted nobody on any
    // control plane, and the bundle's seeded `PT_ONFAILURE_URL=` would have blanked
    // the profile's value even once it was loaded (a later empty line wins).
    for (const name of ['platinum-alert-cron-alert.service', 'platinum-cas-gc-alert.service', 'platinum-vol-sweep-alert.service']) {
      const unit = readFileSync(join(import.meta.dir, '../../../infra/systemd', name), 'utf8');
      const files = [...unit.matchAll(/^EnvironmentFile=(.+)$/gm)].map((m) => m[1]);
      expect(files).toEqual(['-/etc/platinum.env', '-/etc/platinum/alert.env', '-/etc/platinum/host.env']);
    }
    const bundle = readFileSync(join(import.meta.dir, '../../../infra/deploy-bundle.sh'), 'utf8');
    expect(bundle).not.toContain('PT_ONFAILURE_URL=\\n');
    expect(bundle).toContain(`sed -i '/^PT_ONFAILURE_URL=$/d' /etc/platinum/alert.env`);
  });
});

// ── DB-unreachable blindness (DATA-C2) ───────────────────────────────────────
// A hand-rolled tagged-template stand-in for postgres.Sql. postgres.Sql is not
// structurally satisfiable, so it goes through `as any`. Each call consumes the
// next scripted outcome: 'ok' → [{n:0}], 'fail' → reject, 'empty' → [], or an
// explicit row array.
type Outcome = 'ok' | 'fail' | 'empty' | { rows: any[] };

// The order gather() issues its checks in. Pinned by 'CHECK_KEYS matches
// gather()' below, so this cannot rot without a test going red.
const CHECK_KEYS = [
  'stuckProvisioning', 'silentHosts', 'readyHosts', 'unreachableReadyHosts', 'cpSamplerStaleSec', 'queueBacklog', 'queueStalled', 'failedCommands', 'fullHosts',
  'fleetSlots', 'hostErrorSpike', 'recurringFailure', 'cordonedOrDiskCrit', 'diskCritical',
  'cordonedDetail', 'failedBuilds', 'userFacingDenials', 'hostVmLoss', 'ourDbConns',
  'staleBackups', 'diskDaysToValve', 'diskTrendDetail', 'restorableDestroyed', 'destroyedDetail', 'staleBackupDetail',
  // The post-cutover billing watch. Each degenerates to one indexed app_config
  // lookup while no coverage boundary is set, so they cost nothing on a fleet
  // that has not cut over and cannot fire before one exists.
  'cutoverUncoveredRows', 'cutoverStraddling', 'segmentInvariantBreaches',
  // The writer fence. Like the three above it degenerates to one indexed lookup
  // while no coverage boundary is set, so it costs nothing on a fleet that has
  // not cut over and cannot fire before one exists.
  'writerFenceHits',
  'fenceMissing',
  // The uptime sampler's own scan budget: the cause (the fleet no longer fits
  // in one cycle) and the consequence (watermarks ageing). Appended last, so
  // the positional script above keeps binding every earlier check to the same
  // metric it always did.
  'billingSampleCeilingPct',
  // billingUnsettledSec is split in two (#3290); foldDerived takes their max.
  'billingUnsettledComputeSec',
  'billingUnsettledStorageSec',
  // The spend-limit evaluator's heartbeat: the only database-visible evidence
  // that limits are being enforced at all.
  'spendGateStaleSec',
  // Shadow-usage retention. Both are one index probe on the partial
  // (delivered_at) WHERE state = 'delivered' index and both return 0 on a fleet
  // that has never captured anything.
  'usageExportRetentionLagSec',
  'usageExportUnprunedAgeSec',
  'stuckStopping',
  // Volumes v1: committed data not where it should be.
  'volUnflushedStale', 'volMergeFailed', 'volMergeBacklogAgeSec', 'volSweepStaleSec', 'volSweepStallSec', 'volSweepVolumes', 'casSweepStaleSec', 'volCommitJsonLag', 'volSweepAborted', 'volOrgsUnmeasured',
  'volMetaFlushLag', 'volFastAckPendingStale', 'volFastAckLost',
  'buildsWithoutHost', 'heavyStalledHosts',
  'casGcStuckHosts',
  // Publisher-side WAL held back by logical replication slots (2026-10-16).
  'walSlotRetainedMb',
  'walSlotInactiveMin',
  'volRpoBreached',
  'volRpoBreachedLong',
  // A live root or work disk that is not saving (2026-10-27).
  'volLiveSaveStalled',
  // A running guest its host cannot reach (2026-11-02).
  'guestUnreachable',
  'chStuckExits',
  // The block sweep's pause switch, and who set it (2026-11-01).
  'volSweepPausedSec', 'volSweepPausedDetail',
  // Why the last sweep run's aborted orgs aborted.
  'volSweepAbortedDetail',
  // The capacity plan the region leader stores (capacitySampler.ts, 2026-11-02).
  'capacityHostsToBuy', 'capacityCriticalPools', 'capacityPlanAgeSec', 'capacityDetail',
  // A volume mount its host fenced (2026-11-07).
  'volFencedMounts', 'volFencedMountsLong',
  // Where each host's edge takes its routes from (kortix-ai/platinum#3249, 2026-11-12).
  'edgeRoutesFromDb', 'edgeRoutesDead', 'edgePreviewFailing',
  // Runners: GitHub Actions jobs on Platinum VMs (2026-11-22).
  'runnerQueueStuck', 'runnerQueueDetail', 'runnerSpawnFailed', 'runnerVmsLeaked', 'runnerWebhookSilentSec',
  // The runner controller's last finished pass (runners/controller.ts heartbeat).
  'runnerControllerAgeSec', 'runnerQueueP90Sec', 'runnerOrgsAtCap', 'runnerCapDetail',
  // Held commit metadata the bucket lost (vol/meta.ts verifyHeldMeta, 2026-12-07).
  'volMetaLost',
  // Objects the volume scrub found missing with no copy to write back (vol/scrub.ts).
  'volObjectsMissing',
  // A stuck Cloud Hypervisor exit past the reaper's handoff (ch_stuck_exit).
  'chStuckExitsLong',
] as const;
// adoptLegacyAlertState: the one-time copy of the home region's app_config
// alert state into region_state. Bookkeeping, not a check, and order-free.
const isAdoption = (q: string) => q.startsWith('WITH marker AS');
// run() reads the last-good map BEFORE gather() to pick the slow checks it
// reuses (#3290). Bookkeeping, not a scripted check: answered empty, so these
// mocks keep binding CHECK_KEYS by position and every slow check is sent.
const isLastGoodRead = (q: string) => q.startsWith("SELECT value FROM region_state WHERE key = 'alert.last_good_metrics'");
function makeSql(script: Outcome[], fallback: Outcome = 'ok') {
  const calls: string[] = [];
  const fn: any = (strings: TemplateStringsArray, ..._v: any[]) => {
    // See makeKeyedSql: `sql` is a tagged template AND a callable value-list
    // builder. Not modelling the second form makes every query that uses it
    // reject, which reads as a DB failure the test never intended.
    if (!Array.isArray((strings as any)?.raw)) return { __fragment: strings } as any;
    const q = strings.join('?').replace(/\s+/g, ' ').trim();
    // run() adopts the home region's legacy alert state before gather(); that
    // bookkeeping statement is not a scripted check (see isAdoption).
    if (isAdoption(q)) return Promise.resolve([]);
    if (isLastGoodRead(q)) return Promise.resolve([]);
    calls.push(q);
    const o = calls.length <= script.length ? script[calls.length - 1] : fallback;
    if (o === 'fail') return Promise.reject(new Error('ECONNREFUSED'));
    if (o === 'empty') return Promise.resolve([]);
    if (o === 'ok') return Promise.resolve([{ n: 0 }]);
    return Promise.resolve(o.rows);
  };
  fn.calls = calls;
  return fn;
}

// Scripting `sql` by POSITION was a live trap: gather()'s Nth call is its Nth
// check, so inserting a check (as the 2026-08-07 cordon/disk split did) shifted
// every later value onto the wrong metric. That fails loudly only if a total is
// also asserted — otherwise the suite happily keeps passing while checking the
// wrong things.
//
// This binds outcomes to check NAMES instead. `probes` serves the 'select 1'
// calls (which are not checks and are order-sensitive by nature); everything
// else is matched against the key of the check being issued, so checks may be
// added or reordered freely.
function makeKeyedSql(opts: { probes?: Outcome[]; checks?: Record<string, Outcome>; fallback?: Outcome }) {
  const { probes = [], checks = {}, fallback = 'ok' } = opts;
  const calls: string[] = [];
  let probeN = 0, checkN = 0;
  const serve = (o: Outcome) => {
    if (o === 'fail') return Promise.reject(new Error('ECONNREFUSED'));
    if (o === 'empty') return Promise.resolve([]);
    if (o === 'ok') return Promise.resolve([{ n: 0 }]);
    return Promise.resolve(o.rows);
  };
  const fn: any = (strings: TemplateStringsArray, ..._v: any[]) => {
    // postgres.js `sql` is ALSO callable: sql(array) builds a value list, and
    // gather() uses it for the host-health kind filter. Called that way there is
    // no TemplateStringsArray — model it, or every query using it throws and the
    // whole check array fails for a reason that has nothing to do with the test.
    if (!Array.isArray((strings as any)?.raw)) return { __fragment: strings } as any;
    const q = strings.join('?').replace(/\s+/g, ' ').trim();
    if (isAdoption(q)) return Promise.resolve([]);
    if (isLastGoodRead(q)) return Promise.resolve([]);
    calls.push(q);
    if (q === 'select 1') return serve(probes[probeN++] ?? 'ok');
    const key = CHECK_KEYS[checkN++];
    // An unknown key means CHECK_KEYS drifted from gather() — fail loudly rather
    // than silently serving the fallback for a check nobody scripted.
    if (key === undefined) return Promise.reject(new Error(`unscripted check #${checkN}`));
    return serve(checks[key] ?? fallback);
  };
  fn.calls = calls;
  return fn;
}

const noSleep = async () => {};

describe('probeDb / probeDbWithRetry', () => {
  test('true on first success', async () => {
    const sql = makeSql(['ok']);
    expect(await probeDb(sql)).toBe(true);
    expect(sql.calls).toHaveLength(1);
  });

  test('false when the query rejects', async () => {
    expect(await probeDb(makeSql(['fail']))).toBe(false);
  });

  test('retries and succeeds on the second attempt', async () => {
    const sql = makeSql(['fail', 'ok']);
    let slept = 0;
    expect(await probeDbWithRetry(sql, 3, 2000, async () => { slept++; })).toBe(true);
    expect(sql.calls).toHaveLength(2);
    expect(slept).toBe(1);
  });

  test('false after 3 failures, sleeping exactly twice', async () => {
    const sql = makeSql(['fail', 'fail', 'fail']);
    let slept = 0;
    expect(await probeDbWithRetry(sql, 3, 2000, async () => { slept++; })).toBe(false);
    expect(sql.calls).toHaveLength(3);
    expect(slept).toBe(2);
  });
});

describe('gather', () => {
  test('CHECK_KEYS matches gather() exactly — the keyed mock depends on it', async () => {
    const g = await gather(makeSql([], 'ok'), cfg);
    expect(g.keys).toEqual([...CHECK_KEYS]);
  });

  test('reports which checks failed without killing the run', async () => {
    const sql = makeKeyedSql({ checks: {
      stuckProvisioning: 'fail',
      fleetSlots: { rows: [{ n: 2 }] },
      cordonedOrDiskCrit: { rows: [{ n: 4 }] },
      failedBuilds: { rows: [{ n: 3 }] },
      userFacingDenials: { rows: [{ n: 7 }] },
    } });
    const g = await gather(sql, cfg);
    expect(g.total).toBe(CHECK_KEYS.length);
    expect(g.failed).toEqual(['stuckProvisioning']);
    expect(g.metrics.stuckProvisioning).toBe(0);
    expect(g.metrics.cordonedOrDiskCrit).toBe(4);
    expect(g.metrics.userFacingDenials).toBe(7);
    expect(g.metrics.fleetSlots).toBe(2);
    expect(g.metrics.failedBuilds).toBe(3);
  });

  test('a fulfilled-but-empty rowset marks the key failed instead of throwing', async () => {
    const sql = makeSql(['empty']);
    const g = await gather(sql, cfg);
    expect(g.failed).toEqual(['stuckProvisioning']);
    expect(g.metrics.stuckProvisioning).toBe(0);
  });
});

describe('the retention alert measures the window the pruner actually enforces', () => {
  // Two copies of the floor arithmetic is how a page starts describing a cutoff
  // that nothing enforces: the alert would go quiet at one age and the pruner
  // would delete at another, and the disagreement is invisible until someone
  // reads both files. There is no import to share here -- src/config.ts opens a
  // second connection pool at import time and this cron deliberately owns its
  // own client -- so the agreement is asserted against the source instead.
  const retention = readFileSync(join(import.meta.dir, '..', 'src', 'openmeter', 'retention.ts'), 'utf8');
  const cron = readFileSync(join(import.meta.dir, 'alert-cron.ts'), 'utf8');

  test('the deduplication margin is the same two days on both sides', () => {
    expect(retention).toContain('const DEDUP_MARGIN_MS = 2 * 24 * 3600_000;');
    expect(cron).toContain('2 * 86400');
  });

  test('both raise the configured window to the same two floors', () => {
    const at = retention.indexOf('export function effectiveRetentionMs');
    expect(at).toBeGreaterThan(0);
    const body = retention.slice(at, retention.indexOf('export type PruneResult'));
    expect(body).toContain('o.dedupWindowMs + DEDUP_MARGIN_MS');
    expect(body).toContain('o.reconcileLookbackMs');
    const check = cron.slice(cron.indexOf("['usageExportRetentionLagSec'"));
    expect(check).toContain('usage_export_reconcile_lookback_hours');
    expect(check).toContain('usageExportDedupHours');
  });

  test('the alert reads the deduplication window from the exporter\'s own variable', () => {
    expect(cron).toContain("num('PT_USAGE_EXPORT_DEDUP_WINDOW_HOURS', 768)");
    const runtime = readFileSync(join(import.meta.dir, '..', 'src', 'openmeter', 'runtime.ts'), 'utf8');
    expect(runtime).toContain('PT_USAGE_EXPORT_DEDUP_WINDOW_HOURS || 768');
  });
});

describe('shadow-usage retention has to page on the silent failures', () => {
  // Both of these are failures of ABSENCE. A pruner that is losing ground logs
  // a successful run every time, and a fleet with retention disabled has no
  // pruner to log anything at all. Neither shows up in a counter of things that
  // happened, which is why both are measured as the age of the oldest row.
  const base: Metrics = { ...zero };

  test('retention falling behind its own cutoff pages, and says which knobs move it', () => {
    const a = evaluate({ ...base, usageExportRetentionLagSec: 9 * 3600 }, cfg);
    expect(a.map((x) => x.key)).toEqual(['usage_export_retention_behind']);
    expect(a[0].message).toContain('9h behind');
    expect(a[0].message).toContain('usage_export_retention_run_budget_ms');
    // It must not read as lost usage: nothing prunable is undelivered.
    expect(a[0].message).toContain('never pruned');
  });

  test('lag inside the threshold is the schedule, not an incident', () => {
    // Retention deletes rows that are weeks old. Minutes of lag is the pruner
    // waiting for its next run, and a page for that is a page nobody reads.
    expect(evaluate({ ...base, usageExportRetentionLagSec: 900 }, cfg)).toHaveLength(0);
  });

  test('capture on with no retention window at all pages separately', () => {
    // Distinct from the lag alert on purpose: there is no cutoff to be behind,
    // and the fix is different -- set a window rather than widen a budget.
    const a = evaluate({ ...base, usageExportUnprunedAgeSec: 45 * 86400 }, cfg);
    expect(a.map((x) => x.key)).toEqual(['usage_export_retention_off']);
    expect(a[0].message).toContain('45 days old');
    expect(a[0].message).toContain('append-only');
  });

  test('a young outbox with no retention window is not yet a finding', () => {
    expect(evaluate({ ...base, usageExportUnprunedAgeSec: 3 * 86400 }, cfg)).toHaveLength(0);
  });
});

describe('every host heartbeating yet unreachable from the CP is the CP\'s network', () => {
  // prod us-east 2026-11-19 07:01-10:11: the CP's private NIC lost its address
  // after a provider power cycle. The host kept heartbeating, so host_silent and
  // readyHosts stayed green; the CP could not reach :18048 and placed nothing for
  // 3 h. The only page was user_denied, which pointed at capacity.
  const base: Metrics = { ...zero };

  test('THE INCIDENT: the only ready host heartbeats but is unreachable → no_placeable_host, blaming the CP', () => {
    const a = evaluate({ ...base, readyHosts: 1, unreachableReadyHosts: 1 }, cfg);
    expect(a.map((x) => x.key)).toEqual(['no_placeable_host']);
    expect(a[0].severity).toBe('critical');
    expect(a[0].message).toContain(':18048');
    expect(a[0].message).toContain('private interface');
  });

  test('one unreachable host among several is not this page (host events cover it)', () => {
    expect(evaluate({ ...base, readyHosts: 3, unreachableReadyHosts: 1 }, cfg).map((x) => x.key)).not.toContain('no_placeable_host');
  });

  test('no ready hosts at all is not this page', () => {
    expect(evaluate({ ...base, readyHosts: 0, unreachableReadyHosts: 0 }, cfg).map((x) => x.key)).not.toContain('no_placeable_host');
  });
});

describe('all hosts silent at once is the CP, not the fleet', () => {
  // 2026-08-07 21:15: all 3 ready hosts read as silent for exactly ONE tick and
  // were back at 0 two minutes later. Their agents never stopped — every
  // heartbeat was 3-4s old with 46 VMs running. Six minutes earlier the CP had
  // logged "canceling statement due to statement timeout". The shared component
  // stalled, every last_heartbeat aged together, and the page said "host down or
  // not polling" about three healthy machines.
  const base: Metrics = { ...zero };

  test('ALL ready hosts silent → blames the control plane, not the hosts', () => {
    const a = evaluate({ ...base, silentHosts: 3, readyHosts: 3 }, cfg);
    expect(a.map((x) => x.key)).toEqual(['cp_cannot_see_fleet']);
    expect(a[0].message).toContain('control-plane or database');
    // It must NOT tell someone three hosts are down.
    expect(a[0].message).not.toContain('host down or not polling');
  });

  test('SOME hosts silent is still a real host alert', () => {
    // The discrimination has to be narrow: one dead host in a fleet of three is
    // exactly what this check exists to catch.
    const a = evaluate({ ...base, silentHosts: 1, readyHosts: 3 }, cfg);
    expect(a.map((x) => x.key)).toEqual(['host_silent']);
    expect(a[0].message).toContain('host down or not polling');
  });

  test('a SINGLE-host fleet going silent is still that host', () => {
    // With one host, "all of them" and "that one" are the same set, and the
    // host is the likelier culprit. Guarded by readyHosts > 1.
    const a = evaluate({ ...base, silentHosts: 1, readyHosts: 1 }, cfg);
    expect(a.map((x) => x.key)).toEqual(['host_silent']);
  });

  test('a broken readyHosts check cannot suppress the host alert', () => {
    // readyHosts defaults to 0 when its query fails. That must degrade to the
    // ORIGINAL alert, never to silence.
    const a = evaluate({ ...base, silentHosts: 2, readyHosts: 0 }, cfg);
    expect(a.map((x) => x.key)).toEqual(['host_silent']);
  });
});

describe('re-notify gate — no alert may page twice for the same thing', () => {
  // 2026-08-07, twice in one day:
  //   - a cordon on 51.159.221.6 re-paged every ~2 min for over a DAY
  //   - three builds failed at 14:01 and the identical critical was delivered
  //     every tick until the 30m window rolled off
  // Both were true. Neither repeat carried information the first did not. This
  // gate is the backstop that makes it structurally impossible, for every alert
  // key including ones that do not exist yet.
  const A = (key: string, count = 1) => ({ key, severity: 'critical', count, message: key } as any);
  const T0 = 1_000_000;

  test('first sighting is delivered', () => {
    const { send, next } = decideDeliveries([A('build_failed', 3)], {}, T0);
    expect(send.map((a) => a.key)).toEqual(['build_failed']);
    expect(next.build_failed).toMatchObject({ at: T0, count: 3, severity: 'critical' });
  });

  test('the SAME alert, unchanged, is never delivered again', () => {
    let state = decideDeliveries([A('build_failed', 3)], {}, T0).next;
    // 15 ticks across the 30-minute window — the exact shape of today's noise.
    for (let i = 1; i <= 15; i++) {
      const r = decideDeliveries([A('build_failed', 3)], state, T0 + i * 120_000);
      expect(r.send, `tick ${i} must be silent`).toHaveLength(0);
      state = r.next;
    }
  });

  test('but ESCALATION always pages — 3 failures becoming 40 is new information', () => {
    const state = decideDeliveries([A('build_failed', 3)], {}, T0).next;
    const r = decideDeliveries([A('build_failed', 40)], state, T0 + 120_000);
    expect(r.send.map((a) => a.count)).toEqual([40]);
  });

  test('a problem nobody fixed still nags, hourly rather than every 2 minutes', () => {
    const state = decideDeliveries([A('host_cordoned')], {}, T0).next;
    expect(decideDeliveries([A('host_cordoned')], state, T0 + 59 * 60_000).send).toHaveLength(0);
    expect(decideDeliveries([A('host_cordoned')], state, T0 + 60 * 60_000).send).toHaveLength(1);
  });

  test('the reminder clock runs from the ANNOUNCEMENT, not the last tick', () => {
    // Carrying the previous record forward unchanged is load-bearing: stamping
    // `at` on every quiet tick would push the deadline forward for ever and the
    // hourly reminder would never arrive.
    let state = decideDeliveries([A('x')], {}, T0).next;
    for (let i = 1; i <= 20; i++) state = decideDeliveries([A('x')], state, T0 + i * 120_000).next;
    expect(state.x.at).toBe(T0);
  });

  test('ESCALATION always pages, even when the count goes DOWN', () => {
    // The gate I shipped on 2026-08-07 compared counts only. fleet_capacity_low
    // is INVERTED and fleetSlotsCrit(4) < fleetSlotsWarn(12), so every
    // warning→critical transition carried a LOWER count and the critical was
    // held for a full hour. The warning-before-refusal became a page after it.
    const warn = { key: 'fleet_capacity_low', severity: 'warning', count: 3, message: 'w' } as any;
    const crit = { key: 'fleet_capacity_low', severity: 'critical', count: 1, message: 'c' } as any;
    const state = decideDeliveries([warn], {}, T0).next;
    const r = decideDeliveries([crit], state, T0 + 120_000);
    expect(r.send.map((a) => a.severity), 'a critical must never be held behind a warning').toEqual(['critical']);
    expect(r.next.fleet_capacity_low.at, 'and the hourly clock restarts at the escalation').toBe(T0 + 120_000);
  });

  test('but a DE-escalation is not treated as news', () => {
    const crit = { key: 'x', severity: 'critical', count: 5, message: 'c' } as any;
    const warn = { key: 'x', severity: 'warning', count: 1, message: 'w' } as any;
    const state = decideDeliveries([crit], {}, T0).next;
    expect(decideDeliveries([warn], state, T0 + 120_000).send).toHaveLength(0);
  });

  test('a de-escalation cannot be replayed as an escalation on the next tick', () => {
    // The held branch must carry the severity forward; dropping it would let
    // critical → warning → warning read as an escalation and re-page.
    const crit = { key: 'x', severity: 'critical', count: 5, message: 'c' } as any;
    const warn = { key: 'x', severity: 'warning', count: 1, message: 'w' } as any;
    let st = decideDeliveries([crit], {}, T0).next;
    st = decideDeliveries([warn], st, T0 + 120_000).next;
    expect(decideDeliveries([warn], st, T0 + 240_000).send).toHaveLength(0);
  });

  test('RECOVERING capacity does not re-page as though it were deteriorating', () => {
    // The other half of the inverted-metric bug. With the raw slot number as
    // `count`, 3 slots → 8 slots reads as "the count went UP, so it got worse"
    // and re-delivers "headroom is down to 8" — and because the message embeds
    // the slot number, Better Stack opens a DISTINCT issue per jog instead of
    // grouping. Normalising to a deficit is what makes "worse" mean worse.
    const zero: any = { stuckProvisioning: 0, silentHosts: 0, queueBacklog: 0, failedCommands: 0,
      fullHosts: 0, hostErrorSpike: 0, cordonedOrDiskCrit: 0, diskCritical: 0, recurringFailure: 0,
      userFacingDenials: 0, fleetSlots: Number.POSITIVE_INFINITY, failedBuilds: 0, buildsWithoutHost: 0, hostVmLoss: 0, ourDbConns: 0 };
    const at = (slots: number) => evaluate({ ...zero, fleetSlots: slots }, cfg, Number.MAX_SAFE_INTEGER)
      .filter((a) => a.key === 'fleet_capacity_low');

    // Settle at 3 slots (critical), then recover to 8 and 10 — both still under
    // the warn line, so the alert keeps firing, but nothing got worse.
    let st = decideDeliveries(at(3), {}, T0).next;
    const r8 = decideDeliveries(at(8), st, T0 + 120_000);
    expect(r8.send, 'recovering 3 → 8 slots is not new information').toHaveLength(0);
    st = r8.next;
    const r10 = decideDeliveries(at(10), st, T0 + 240_000);
    expect(r10.send, 'recovering 8 → 10 slots is not new information either').toHaveLength(0);
  });

  test('THE REAL TRACE: 11,10,9,8,6,3,2 slots must not go silent at the bottom', () => {
    // Run the actual evaluate() so the count normalisation is exercised end to
    // end, not just decideDeliveries in isolation.
    const zero: any = { stuckProvisioning: 0, silentHosts: 0, queueBacklog: 0, failedCommands: 0,
      fullHosts: 0, hostErrorSpike: 0, cordonedOrDiskCrit: 0, diskCritical: 0, recurringFailure: 0,
      userFacingDenials: 0, fleetSlots: Number.POSITIVE_INFINITY, failedBuilds: 0, buildsWithoutHost: 0, hostVmLoss: 0, ourDbConns: 0 };
    let state: any = {};
    const delivered: Array<{ slots: number; severity: string }> = [];
    let t = T0;
    for (const slots of [11, 10, 9, 8, 6, 3, 2]) {
      const alerts = evaluate({ ...zero, fleetSlots: slots }, cfg, Number.MAX_SAFE_INTEGER)
        .filter((a) => a.key === 'fleet_capacity_low');
      const r = decideDeliveries(alerts, state, t);
      state = r.next;
      for (const a of r.send) delivered.push({ slots, severity: a.severity });
      t += 120_000;
    }
    // Deteriorating capacity must keep paging, and the crossing into critical
    // must be among them — that is the whole purpose of the check.
    expect(delivered.some((d) => d.severity === 'critical'),
      'the fleet running out of capacity must page as critical').toBe(true);
    expect(delivered.length, 'a monotonic slide must not deliver only its first tick').toBeGreaterThan(1);
  });

  test('a resolved-then-recurring problem is news again', () => {
    const state = decideDeliveries([A('host_silent')], {}, T0).next;
    const cleared = decideDeliveries([], state, T0 + 120_000).next;   // stopped firing → record dropped
    expect(cleared.host_silent).toBeUndefined();
    expect(decideDeliveries([A('host_silent')], cleared, T0 + 240_000).send).toHaveLength(1);
  });

  test('keys are independent — a held alert never masks a different one', () => {
    const state = decideDeliveries([A('build_failed')], {}, T0).next;
    const r = decideDeliveries([A('build_failed'), A('stuck_provisioning')], state, T0 + 120_000);
    expect(r.send.map((a) => a.key)).toEqual(['stuck_provisioning']);
  });

  test('db_unreachable is NEVER gated — its state store is the thing that is down', async () => {
    const posts: any[] = [];
    for (let i = 0; i < 3; i++) {
      // A fresh client per cycle: the scripted probe outcomes are consumed, and
      // the real cron is a new process every 2 minutes anyway.
      const sql = makeKeyedSql({ probes: ['fail', 'fail', 'fail'], fallback: 'fail' });
      await run(sql, { ...cfg, webhookUrl: 'https://hook' },
        { post: async (u: string, p: any) => { posts.push(p); }, now: () => new Date('2026-08-07T00:00:00Z'),
          host: () => 'cp-1', sleep: noSleep });
    }
    expect(posts).toHaveLength(3);
    expect(posts.every((p) => p.alerts[0].key === 'db_unreachable')).toBe(true);
  });

  test('EVERY alert key evaluate() can emit is covered by the gate', () => {
    // A new check added later gets this for free — the gate sits at the single
    // delivery choke point, so there is no path around it. This test fails if
    // someone reintroduces one.
    const src = require('fs').readFileSync('scripts/alert-cron.ts', 'utf8');
    const body = src.slice(src.indexOf('export async function run('));
    const deliveries = body.split('\n').filter((l: string) =>
      l.includes('deps.post(') || l.includes('deps.raise('));
    expect(deliveries.length, 'delivery sites found').toBeGreaterThan(0);
    // The gate must run before any of them.
    expect(body.indexOf('decideDeliveries(')).toBeGreaterThan(-1);
    for (const site of deliveries) {
      expect(body.indexOf('decideDeliveries('), `gate must precede: ${site.trim()}`)
        .toBeLessThan(body.indexOf(site));
    }
  });
});

describe('cordon announce-once', () => {
  // A cordon is latched: it persists until something clears it, and for
  // host_reset/probation that something is a person. 51.159.221.6 re-paged
  // every ~2 minutes for over a day. These pin the two halves of the rule:
  // stamp after a delivered cordon page, and NEVER stamp otherwise.
  const cordonAlert = { key: 'host_cordoned', severity: 'critical', count: 1, message: 'x' } as any;
  const stamped = (sql: any) => sql.calls.filter((q: string) => q.includes('cordonAlertedAt') && q.startsWith('UPDATE'));

  test('a DELIVERED cordon page stamps the marker exactly once', async () => {
    const sql = makeKeyedSql({ checks: { cordonedOrDiskCrit: { rows: [{ n: 1 }] }, fleetSlots: { rows: [{ n: 39 }] } } });
    const posts: any[] = [];
    await run(sql, { ...cfg, webhookUrl: 'https://hook' },
      { post: async (u: string, p: any) => { posts.push({ u, p }); }, now: () => new Date('2026-08-07T00:00:00Z'),
        host: () => 'cp-1', sleep: noSleep });
    expect(posts).toHaveLength(1);
    expect(stamped(sql)).toHaveLength(1);
  });

  test('an UNDELIVERED cordon page stamps NOTHING — silence is never bought by a failure', async () => {
    const sql = makeKeyedSql({ checks: { cordonedOrDiskCrit: { rows: [{ n: 1 }] }, fleetSlots: { rows: [{ n: 39 }] } } });
    await expect(run(sql, { ...cfg, webhookUrl: 'https://hook' },
      { post: async () => { throw new Error('webhook POST 404'); }, now: () => new Date('2026-08-07T00:00:00Z'),
        host: () => 'cp-1', sleep: noSleep })).rejects.toThrow();
    expect(stamped(sql)).toHaveLength(0);
  });

  test('a run with NO cordon alert never stamps', async () => {
    const sql = makeKeyedSql({ checks: { fleetSlots: { rows: [{ n: 39 }] }, silentHosts: { rows: [{ n: 2 }] } } });
    const posts: any[] = [];
    await run(sql, { ...cfg, webhookUrl: 'https://hook' },
      { post: async (u: string, p: any) => { posts.push({ u, p }); }, now: () => new Date('2026-08-07T00:00:00Z'),
        host: () => 'cp-1', sleep: noSleep });
    expect(posts).toHaveLength(1);                       // host_silent did fire
    expect(stamped(sql)).toHaveLength(0);                // but nothing was cordoned
  });
});

describe('run', () => {
  const webhookCfg: Config = { ...cfg, webhookUrl: 'https://hook' };
  const deps = () => {
    const posts: { url: string; payload: any }[] = [];
    return { posts, deps: { post: async (url: string, payload: any) => { posts.push({ url, payload }); },
                            now: () => new Date('2026-07-22T00:00:00Z'), host: () => 'cp-1',
                            sleep: noSleep } };
  };

  test('DB unreachable forces exactly one critical db_unreachable post', async () => {
    const sql = makeSql(['fail', 'fail', 'fail'], 'fail');
    const { posts, deps: d } = deps();
    const alerts = await run(sql, webhookCfg, d);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].key).toBe('db_unreachable');
    expect(posts).toHaveLength(1);
    expect(posts[0].payload.severity).toBe('critical');
    expect(posts[0].payload.alerts[0].key).toBe('db_unreachable');
    // The probe must run BEFORE the checks: gather's queries never issued.
    expect(sql.calls).toHaveLength(3);
    expect(sql.calls.every((q: string) => q === 'select 1')).toBe(true);
  });

  test('a full control-plane root disk pages even when the database is down', async () => {
    const sql = makeSql(['fail', 'fail', 'fail'], 'fail');
    const { posts, deps: d } = deps();
    const GiB = 1024 ** 3;
    const alerts = await run(sql, webhookCfg, { ...d, rootDisk: () => ({ path: '/', totalBytes: 17 * GiB, freeBytes: 0.4 * GiB }) });
    expect(alerts.map(a => a.key)).toEqual(['db_unreachable', 'cp_root_disk:cp-1']);
    expect(posts[0].payload.alerts[1].severity).toBe('critical');
  });

  // 2026-11-11: four inference vendors failed in two weeks and none paged.
  test('a refused inference vendor pages through run(); never outside production, never on a tick the database is down', async () => {
    const refused = { key: 'inference_vendor_refused:zen', severity: 'critical' as const, count: 120,
      message: 'inference vendor zen is out of balance (HTTP 402, seen by the probe).' };
    let calls = 0;
    const inference = async (_sql: unknown, c: { windowMin: number; unservedMin: number }) => {
      calls += 1;
      expect(c).toEqual({ windowMin: 10, unservedMin: 3 });
      return [refused];
    };
    const { posts, deps: d } = deps();
    const alerts = await run(makeKeyedSql({ checks: { fleetSlots: { rows: [{ n: 39 }] } } }), webhookCfg, { ...d, inference });
    expect(alerts.map((a) => a.key)).toEqual(['inference_vendor_refused:zen']);
    expect(posts[0].payload.severity).toBe('critical');
    expect(calls).toBe(1);

    const off = await run(makeKeyedSql({ checks: { fleetSlots: { rows: [{ n: 39 }] } } }), { ...webhookCfg, inferenceCheckEnabled: false }, { ...deps().deps, inference });
    expect(off).toHaveLength(0);
    const down = await run(makeSql(['fail', 'fail', 'fail'], 'fail'), webhookCfg, { ...deps().deps, inference });
    expect(down.map((a) => a.key)).toEqual(['db_unreachable']);
    expect(calls).toBe(1);

    // A check that throws costs only itself.
    const broken = await run(makeKeyedSql({ checks: { fleetSlots: { rows: [{ n: 39 }] } } }), webhookCfg,
      { ...deps().deps, inference: async () => { throw new Error('boom'); } });
    expect(broken).toHaveLength(0);
  });

  // 2026-12-10: the home database lost us-east's slot and nothing paged for 12 h.
  test('global replication down pages through run(); never on a tick the database is down', async () => {
    const down = { key: 'global_replication_down', severity: 'critical' as const, count: 1,
      message: 'global-table replication into this region is down for 5 runs in a row (about 10 min): slot pt_us_east does not exist on the home database.' };
    let calls = 0;
    const replication = async () => { calls += 1; return [down]; };
    const { posts, deps: d } = deps();
    const alerts = await run(makeKeyedSql({ checks: { fleetSlots: { rows: [{ n: 39 }] } } }), webhookCfg, { ...d, replication });
    expect(alerts.map((a) => a.key)).toEqual(['global_replication_down']);
    expect(posts[0].payload.severity).toBe('critical');
    expect(calls).toBe(1);

    const dbDown = await run(makeSql(['fail', 'fail', 'fail'], 'fail'), webhookCfg, { ...deps().deps, replication });
    expect(dbDown.map((a) => a.key)).toEqual(['db_unreachable']);
    expect(calls).toBe(1);

    const broken = await run(makeKeyedSql({ checks: { fleetSlots: { rows: [{ n: 39 }] } } }), webhookCfg,
      { ...deps().deps, replication: async () => { throw new Error('boom'); } });
    expect(broken).toHaveLength(0);
  });

  // 2026-12-29: one us-east process refused every global-database call for 2 h 46 min,
  // ~1,650 settlement rows waited up to 3.2 h, and nothing paged.
  test('the global database breaker and outbox alerts page through run(); never on a tick the database is down', async () => {
    const page = { key: 'global_db_unreachable', severity: 'critical' as const, count: 1,
      message: 'the control plane on cp has refused every global-database call for 165+ min (circuit open)' };
    let calls = 0;
    const globalDb = async () => { calls += 1; return [page]; };
    const { posts, deps: d } = deps();
    const alerts = await run(makeKeyedSql({ checks: { fleetSlots: { rows: [{ n: 39 }] } } }), webhookCfg, { ...d, globalDb });
    expect(alerts.map((a) => a.key)).toEqual(['global_db_unreachable']);
    expect(posts[0].payload.severity).toBe('critical');
    expect(calls).toBe(1);
    const dbDown = await run(makeSql(['fail', 'fail', 'fail'], 'fail'), webhookCfg, { ...deps().deps, globalDb });
    expect(dbDown.map((a) => a.key)).toEqual(['db_unreachable']);
    expect(calls).toBe(1);
    const broken = await run(makeKeyedSql({ checks: { fleetSlots: { rows: [{ n: 39 }] } } }), webhookCfg,
      { ...deps().deps, globalDb: async () => { throw new Error('boom'); } });
    expect(broken).toHaveLength(0);
  });

  // 2026-12-29 22:02:19Z: us-east's database refused a connection for want of slots, and the global
  // one had averaged 97% CPU for 72 h. Neither was measured, so neither paged.
  test('a database out of connection slots pages through run(); never on a tick the database is down', async () => {
    let calls = 0;
    const saved: unknown[] = [];
    const dbCapacity = (s: any, c: typeof webhookCfg) => { calls += 1; return dbCapacityCheck(s, {
      label: 'us-east', vcpus: c.dbVcpus, now: () => Date.UTC(2026, 11, 29, 22, 2, 19),
      sample: async () => Array.from({ length: 5 }, () => ({ maxConn: 100, reserved: 3, used: 89, onCpu: 0 })),
      load: async () => ({ connSince: null, busy: [] }), save: async (_s, _l, st) => { saved.push(st); },
    }); };
    const { posts, deps: d } = deps();
    const alerts = await run(makeKeyedSql({ checks: { fleetSlots: { rows: [{ n: 39 }] } } }), webhookCfg, { ...d, dbCapacity });
    expect(alerts.map((a) => `${a.key} ${a.severity}`)).toEqual(['db_connections_high:us-east critical']);
    expect(posts[0].payload.severity).toBe('critical');
    expect(alerts[0]!.message).toContain('89 of 97 connection slots in use (91%');
    expect(calls).toBe(1);
    expect(saved).toHaveLength(1);
    const dbDown = await run(makeSql(['fail', 'fail', 'fail'], 'fail'), webhookCfg, { ...deps().deps, dbCapacity });
    expect(dbDown.map((a) => a.key)).toEqual(['db_unreachable']);
    expect(calls).toBe(1);
    const broken = await run(makeKeyedSql({ checks: { fleetSlots: { rows: [{ n: 39 }] } } }), webhookCfg,
      { ...deps().deps, dbCapacity: async () => { throw new Error('boom'); } });
    expect(broken).toHaveLength(0);
  });

  test("readConfig: production's databases have their vCPUs for db_busy; PT_ALERT_DB_VCPUS adds or overrides", () => {
    expect(readConfig({ PT_ENV: 'production' }).dbVcpus).toEqual({ global: 1, 'us-east': 0.25 });
    expect(readConfig({ PT_ENV: 'production', PT_ALERT_DB_VCPUS: 'us-east=0.5' }).dbVcpus).toEqual({ global: 1, 'us-east': 0.5 });
    expect(readConfig({ PT_ENV: 'staging' }).dbVcpus).toEqual({});
    expect(readConfig({ PT_ALERT_DB_VCPUS: 'global=0.125' }).dbVcpus).toEqual({ global: 0.125 });
  });

  test('volume S3 API and shared volume file API alerts page through run() with the configured limits', async () => {
    const page = { key: 'vol_s3_5xx_rate', severity: 'critical' as const, count: 30, message: 'volume S3 API: 30 of 100 answers in the last 10 min were 5xx.' };
    let seen: unknown = null;
    const volApi = async (_s: unknown, l: unknown) => { seen = l; return [page]; };
    const { posts, deps: d } = deps();
    const alerts = await run(makeKeyedSql({ checks: { fleetSlots: { rows: [{ n: 39 }] } } }), webhookCfg, { ...d, volApi });
    expect(alerts.map((a) => a.key)).toEqual(['vol_s3_5xx_rate']);
    expect(posts[0].payload.severity).toBe('critical');
    expect(seen).toEqual(webhookCfg.volApi);
    const dbDown = await run(makeSql(['fail', 'fail', 'fail'], 'fail'), webhookCfg, { ...deps().deps, volApi });
    expect(dbDown.map((a) => a.key)).toEqual(['db_unreachable']);
    const broken = await run(makeKeyedSql({ checks: { fleetSlots: { rows: [{ n: 39 }] } } }), webhookCfg,
      { ...deps().deps, volApi: async () => { throw new Error('boom'); } });
    expect(broken).toHaveLength(0);
  });

  test('the volume API and metad store thresholds have their defaults and env knobs', () => {
    expect(readConfig({}).volApi).toEqual({ windowMin: 10, s3ErrPct: 5, s3MinRequests: 20, s3P95Ms: 2000, s3MinLatency: 20, sfsFailPct: 5, sfsBusyPct: 10, sfsMinCalls: 20 });
    expect(readConfig({}).sharedfsKvCommitMs).toBe(100);
    expect(readConfig({}).sharedfsKvGrvMs).toBe(50);
    expect(readConfig({ PT_ALERT_VOL_S3_5XX_PCT: '2', PT_ALERT_VOL_S3_P95_MS: '800', PT_ALERT_VOL_SHAREDFS_BUSY_PCT: '25', PT_ALERT_SHAREDFS_KV_GRV_MS: '20' }))
      .toMatchObject({ volApi: { s3ErrPct: 2, s3P95Ms: 800, sfsBusyPct: 25 }, sharedfsKvGrvMs: 20 });
  });

  test('the inference checks run in production only, every 10 minutes of traffic, paging from 3 unserved requests', () => {
    expect(readConfig({ PT_ENV: 'production' }).inferenceCheckEnabled).toBe(true);
    expect(readConfig({ PT_SENTRY_ENV: 'production' }).inferenceCheckEnabled).toBe(true);
    expect(readConfig({ PT_ENV: 'staging' }).inferenceCheckEnabled).toBe(false);
    expect(readConfig({}).inferenceCheckEnabled).toBe(false);
    expect(readConfig({ PT_ALERT_INFERENCE_FORCE: '1' }).inferenceCheckEnabled).toBe(true);
    expect(readConfig({}).inferenceWindowMin).toBe(10);
    expect(readConfig({}).inferenceUnservedMin).toBe(3);
    expect(readConfig({ PT_ALERT_INFERENCE_WINDOW_MIN: '30', PT_ALERT_INFERENCE_UNSERVED_COUNT: '1' })).toMatchObject({ inferenceWindowMin: 30, inferenceUnservedMin: 1 });
  });

  test('all-clear stays silent', async () => {
    // fleetSlots is INVERTED — its healthy value is a big number, so the 'ok'
    // fallback of n:0 would mean a fleet with zero placement capacity and would
    // rightly fire. Named, so it stays correct wherever the check sits.
    const sql = makeKeyedSql({ checks: { fleetSlots: { rows: [{ n: 39 }] } } });
    const { posts, deps: d } = deps();
    expect(await run(sql, webhookCfg, d)).toHaveLength(0);
    expect(posts).toHaveLength(0);
  });

  test('a mid-run DB death classifies as critical, not degraded', async () => {
    // probe ok, 3 checks fulfil, the tail rejects, then the re-probe fails.
    const sql = makeSql(['ok', 'ok', 'ok', 'ok', 'fail', 'fail', 'fail', 'fail'], 'fail');
    const { posts, deps: d } = deps();
    const alerts = await run(sql, webhookCfg, d);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].key).toBe('db_unreachable');
    expect(alerts[0].severity).toBe('critical');
    expect(posts).toHaveLength(1);
  });

  test('a partial check failure with a live DB still reports the real breaches', async () => {
    const sql = makeKeyedSql({ checks: {
      stuckProvisioning: 'fail',
      silentHosts: { rows: [{ n: 2 }] },
      fleetSlots: { rows: [{ n: 39 }] },
    } });
    const { posts, deps: d } = deps();
    const alerts = await run(sql, webhookCfg, d);
    // This mock has no region_state, so the blind streak cannot be read and
    // fails toward alerting (#3290): the run also says a check did not answer.
    expect(alerts.map(a => a.key)).toEqual(['host_silent', 'alert_checks_blind']);
    expect(alerts[1].message).toContain('stuckProvisioning');
    expect(posts).toHaveLength(1);
  });

  test('an empty webhook URL still dry-runs instead of posting', async () => {
    const sql = makeSql([], 'fail');
    const { posts, deps: d } = deps();
    const alerts = await run(sql, { ...cfg, webhookUrl: '' }, d);
    expect(alerts[0].key).toBe('db_unreachable');
    expect(posts).toHaveLength(0);
  });
});

describe('dbUnreachableAlert', () => {
  test('formats as a critical payload identifying the key', () => {
    const p = formatPayload([dbUnreachableAlert('x')], 'cp-1', 'now');
    expect(p.severity).toBe('critical');
    expect(p.alerts[0].key).toBe('db_unreachable');
    expect(p.text).toContain('cannot reach Postgres');
  });
});

describe('readConfig', () => {
  test('defaults apply when env is empty/invalid', () => {
    const c = readConfig({});
    expect(c.stuckProvisioningMin).toBe(3);
    expect(c.failedCountThreshold).toBe(5);
    expect(c.webhookUrl).toBe('');
  });
  test('valid env overrides; junk falls back to default', () => {
    const c = readConfig({ PT_ALERT_STUCK_PROVISIONING_MIN: '10', PT_ALERT_HOST_SILENT_MIN: 'oops', PT_ALERT_WEBHOOK_URL: 'https://x' });
    expect(c.stuckProvisioningMin).toBe(10);
    expect(c.hostSilentMin).toBe(3); // 'oops' → default
    expect(c.webhookUrl).toBe('https://x');
  });
});


// ── slow-bleed detection ───────────────────────────────────────────────────
// The shape that hid for two days: ONE error class repeating fleet-wide at a
// low rate. 684 "Permission denied (publickey)" transfers over ~48h is ~14/hour
// spread across hosts — never 8-in-5-minutes on a single host, so the existing
// hostErrorSpike check could not fire by construction.
describe('recurring failure class', () => {
  test('a slow steady bleed alerts even though no host spikes', () => {
    const m = { ...zero, hostErrorSpike: 2, recurringFailure: 40 };
    const keys = evaluate(m, cfg).map(a => a.key);
    expect(keys).toContain('recurring_failure');
    expect(keys).not.toContain('host_error_spike');
  });

  test('routine noise below the threshold stays quiet', () => {
    expect(evaluate({ ...zero, recurringFailure: cfg.recurringFailureCount - 1 }, cfg)
      .map(a => a.key)).not.toContain('recurring_failure');
  });

  test('the alert names the query an operator should run next', () => {
    const a = evaluate({ ...zero, recurringFailure: 99 }, cfg).find(x => x.key === 'recurring_failure')!;
    expect(a.message).toContain('host_events');
    expect(a.severity).toBe('warning');
  });
});

// ── a dead webhook must not destroy the findings ───────────────────────────
// Found on prod 2026-07-25: PT_ALERT_WEBHOOK_URL pointed at a revoked Slack
// hook returning 404, so postAlerts threw and the alert content was never
// written anywhere. Every alert this cron raised was destroyed by its own
// delivery failure — the reason the 2026-07-21 storm and the multi-day
// transfer/S3 bleeds paged nobody.
describe('delivery failure', () => {
  // One silent host → exactly one critical alert, then a webhook that 404s.
  const silentHostSql = () => makeSql(['ok', 'ok', { rows: [{ n: 2 }] }], 'ok');
  const deadWebhook = {
    post: async () => { throw new Error('webhook POST 404'); },
    now: () => new Date(0), host: () => 'cp', sleep: noSleep,
  };

  test('findings are logged BEFORE delivery is attempted', async () => {
    const lines: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => { lines.push(a.map(String).join(' ')); };
    try {
      await run(silentHostSql(), { ...cfg, webhookUrl: 'https://hooks.example/dead' }, deadWebhook)
        .catch(() => {});
    } finally { console.log = orig; }
    expect(lines.join('\n')).toContain('host_silent');   // the finding survived the failure
  });

  test('it still throws, so systemd marks the unit failed and OnFailure fires', async () => {
    await expect(
      run(silentHostSql(), { ...cfg, webhookUrl: 'https://hooks.example/dead' }, deadWebhook),
    ).rejects.toThrow('404');
  });
});

// ── Better Stack is the delivery channel, not a webhook ────────────────────
// Platinum runs Better Stack. The prod CP carried a REVOKED Slack hook that
// 404'd every alert (and, before the journal-first fix, destroyed it). With no
// webhook configured the alerts must go where every other Platinum error
// already goes — not silently nowhere.
describe('Better Stack delivery', () => {
  const silentHostSql = () => makeSql(['ok', 'ok', { rows: [{ n: 2 }] }], 'ok');

  test('no webhook → alerts are RAISED, not dropped', async () => {
    const raised: Alert[][] = [];
    const alerts = await run(silentHostSql(), { ...cfg, webhookUrl: '' }, {
      post: async () => { throw new Error('must not post'); },
      raise: async (a) => { raised.push(a); return true; },
      now: () => new Date(0), host: () => 'cp', sleep: noSleep,
    });
    expect(alerts.length).toBeGreaterThan(0);
    expect(raised).toHaveLength(1);
    expect(raised[0].map(a => a.key)).toContain('host_silent');
  });

  test('no webhook AND no DSN → says journal-only instead of claiming delivery', async () => {
    const warns: string[] = [];
    const orig = console.warn;
    console.warn = (...a: unknown[]) => { warns.push(a.map(String).join(' ')); };
    try {
      await run(silentHostSql(), { ...cfg, webhookUrl: '' }, {
        post: async () => { throw new Error('must not post'); },
        raise: async () => false,          // observability not configured
        now: () => new Date(0), host: () => 'cp', sleep: noSleep,
      });
    } finally { console.warn = orig; }
    expect(warns.join('\n')).toContain('journal-only');
  });

  test('an explicit webhook still wins (back-compat for anyone using one)', async () => {
    const posts: unknown[] = [];
    await run(silentHostSql(), { ...cfg, webhookUrl: 'https://hook/x' }, {
      post: async (_u, p) => { posts.push(p); },
      raise: async () => { throw new Error('must not raise when a webhook is set'); },
      now: () => new Date(0), host: () => 'cp', sleep: noSleep,
    });
    expect(posts).toHaveLength(1);
  });
});


// ── Customer build failures must page ────────────────────────────────────────
//
// 2026-07-29: a customer's template build failed three times over ~27 minutes on
// a Dockerfile heredoc buildah 1.33 cannot parse. Every host was healthy, no
// command was stuck, no queue was backed up — so all ten existing checks read
// green and nothing paged. We learned about it when the customer wrote
// "why.. all fails users complain wtf". That is the gap this closes.

describe('the connection-leak threshold tracks the connection ARCHITECTURE', () => {
  // 2026-08-12: prod moved from PlanetScale's transaction pooler (:6432) to a
  // DIRECT connection (:5432), because the pooler was routing a majority of
  // write transactions to a read-only backend — 2,000 SQLSTATE 25006 errors.
  //
  // Pooled, our 8+8 pool multiplexed onto ~5 server backends. Direct, every
  // client connection IS a backend, so the same healthy pool shows as 16 — and
  // the old `>= 16` threshold fired on the new steady state within two hours.
  // Measured at the time: 16 ours / 28 total / 100 max, and ZERO idle
  // connections older than 5 minutes, which is what an actual leak looks like.
  const zero: any = { stuckProvisioning: 0, silentHosts: 0, queueBacklog: 0, failedCommands: 0,
    fullHosts: 0, hostErrorSpike: 0, cordonedOrDiskCrit: 0, diskCritical: 0, recurringFailure: 0,
    userFacingDenials: 0, fleetSlots: Number.POSITIVE_INFINITY, failedBuilds: 0, buildsWithoutHost: 0, hostVmLoss: 0, ourDbConns: 0 };
  const leakAt = (n: number, threshold = dbConnLeakThreshold({})) =>
    evaluate({ ...zero, ourDbConns: n }, { ...cfg, dbConnLeakAt: threshold }, Number.MAX_SAFE_INTEGER)
      .filter((a) => a.key === 'db_conn_leak');

  test('THE 2026-12 FALSE POSITIVE: a healthy control plane at its full pool budget (46) does not page', () => {
    // Dev paged at 34-46 in December 2026: request pool 8 + control pool 8 +
    // the dedicated clients (sweep 4, status 2, billing 2, catalog 6, live 2,
    // background 4, …) total 46 for ONE colour. The old 4×pool+2 threshold
    // knew only about request + control (16 per colour) and fired at 34.
    expect(controlPlaneDbConnections({})).toBe(46);
    expect(dbConnLeakThreshold({})).toBe(94);
    expect(leakAt(40).length).toBe(0);
    expect(leakAt(46).length).toBe(0);
  });

  test('a blue-green swap (two full colours) does not page', () => {
    expect(leakAt(2 * controlPlaneDbConnections({})).length).toBe(0);
  });

  test('a genuinely leaked colour still pages', () => {
    expect(leakAt(dbConnLeakThreshold({})).length).toBe(1);
    expect(leakAt(120).length).toBe(1);
  });

  test('THE 2026-09-17 FALSE POSITIVE: the threshold follows PT_DB_POOL_MAX', () => {
    // The request pool went 8 → 16 and a fixed 34 paged on the next swap: 35
    // held, every one of them a healthy pool member. Same architecture, twice
    // the pool, so twice the number.
    const threshold = dbConnLeakThreshold({ PT_DB_POOL_MAX: '16' });
    expect(threshold).toBe(110);
    expect(leakAt(35, threshold).length).toBe(0);
    expect(leakAt(54, threshold).length).toBe(0);
    expect(leakAt(108, threshold).length).toBe(0);
    expect(leakAt(110, threshold).length).toBe(1);
    expect(leakAt(110, threshold)[0].message).toContain('normal is ~54, ~108 mid-deploy');
  });

  test('it stays critical', () => {
    expect(leakAt(dbConnLeakThreshold({}))[0].severity).toBe('critical');
  });
});

describe('failed builds', () => {
  const m = (over: Partial<Metrics> = {}): Metrics => ({
    stuckProvisioning: 0, silentHosts: 0, queueBacklog: 0, failedCommands: 0,
    fullHosts: 0, hostErrorSpike: 0, cordonedOrDiskCrit: 0, recurringFailure: 0,
    userFacingDenials: 0, fleetSlots: Number.POSITIVE_INFINITY, failedBuilds: 0, buildsWithoutHost: 0, ...over,
  });

  test('ONE failed build pages — a build that reached failed already spent its retries', () => {
    const a = evaluate(m({ failedBuilds: 1 }), cfg);
    expect(a.map(x => x.key)).toContain('build_failed');
    expect(a.find(x => x.key === 'build_failed')!.severity).toBe('critical');
  });

  test('the message points at where the reason actually is', () => {
    // The customer-visible error is just "build failed"; the operator needs to
    // be sent to build_logs or the page is as useless as the error was.
    const a = evaluate(m({ failedBuilds: 2 }), cfg);
    expect(a.find(x => x.key === 'build_failed')!.message).toContain('build_logs');
  });

  test('no failed builds, no page', () => {
    expect(evaluate(m(), cfg).map(x => x.key)).not.toContain('build_failed');
  });
});

describe('guest_unreachable', () => {
  const cfg = readConfig({ PT_ENV: 'production' });
  const m = (over: Partial<Metrics> = {}): Metrics => ({ ...zero, ...over } as Metrics);

  test('a running guest its host cannot reach pages critical (prod 2026-11-02: CH out of descriptors)', () => {
    const a = evaluate(m({ guestUnreachable: 1 }), cfg).find((x) => x.key === 'guest_unreachable');
    expect(a?.severity).toBe('critical');
    expect(a?.message).toContain('ch_fd_table');
  });

  test('none, no page; and the threshold is over a minute of 30 s probes', () => {
    expect(evaluate(m(), cfg).map((x) => x.key)).not.toContain('guest_unreachable');
    expect(cfg.guestUnreachableMisses * 30).toBeGreaterThan(60);
  });

  test('dev/staging (guestUnreachableCheckEnabled=false) never pages wedged test sandboxes', () => {
    expect(evaluate(m({ guestUnreachable: 2 }), { ...cfg, guestUnreachableCheckEnabled: false })).toEqual([]);
  });

  test('readConfig enables the guest unreachable check only for production env', () => {
    expect(readConfig({ PT_ENV: 'production' }).guestUnreachableCheckEnabled).toBe(true);
    expect(readConfig({ PT_SENTRY_ENV: 'production' }).guestUnreachableCheckEnabled).toBe(true);
    expect(readConfig({ PT_ENV: 'staging' }).guestUnreachableCheckEnabled).toBe(false);
    expect(readConfig({}).guestUnreachableCheckEnabled).toBe(false);
    expect(readConfig({ PT_ALERT_GUEST_UNREACHABLE_FORCE: '1' }).guestUnreachableCheckEnabled).toBe(true);
  });
});

describe('ch_stuck_exit', () => {
  const cfg: Config = readConfig({});
  const m = (over: Partial<Metrics> = {}): Metrics => ({ ...zero, ...over } as Metrics);

  test('a fresh stuck exit heals within vold\'s reaper window and does not page', () => {
    expect(evaluate(m({ chStuckExits: 1, chStuckExitsLong: 0 }), cfg).map((x) => x.key)).not.toContain('ch_stuck_exit');
    expect(evaluate(m({ chStuckExits: 3, chStuckExitsLong: 0 }), cfg).map((x) => x.key)).not.toContain('ch_stuck_exit');
  });

  test('one still present past CH_STUCK_EXIT_CRIT_MIN pages critical with the long count', () => {
    const a = evaluate(m({ chStuckExits: 3, chStuckExitsLong: 1 }), cfg).find((x) => x.key === 'ch_stuck_exit');
    expect(a).toBeDefined();
    expect(a!.severity).toBe('critical');
    expect(a!.count).toBe(1);
    expect(a!.message).toContain('over 5 min');
    expect(a!.message).toContain("SELECT id, metadata->'chStuckExits' FROM hosts");
  });
});

describe('volumes v1 alerts', () => {
  // Each is committed data that is not where it should be, and each must page
  // on its own with every other metric healthy.
  const cases: Array<[Partial<Metrics>, string | null]> = [
    [{ volUnflushedStale: 1 }, 'vol_unflushed'],
    [{ volFencedMounts: 1 }, 'vol_mount_fenced'],
    [{ volFencedMounts: 2, volFencedMountsLong: 1 }, 'vol_mount_fenced'],
    [{ volLiveSaveStalled: 1 }, 'vol_live_save_stalled'],
    // M0: past the RPO a warning; past five times it, the commit path is down.
    [{ volRpoBreached: 2 }, 'vol_rpo_breach'],
    [{ volRpoBreached: 2, volRpoBreachedLong: 1 }, 'vol_rpo_breach_sustained'],
    [{ volMergeFailed: 2 }, 'vol_merge_failed'],
    [{ volMergeBacklogAgeSec: 31 * 60 }, 'vol_merge_backlog'],
    [{ volMergeBacklogAgeSec: 29 * 60 }, null],
    [{ volSweepStaleSec: 37 * 3600 }, 'vol_sweep_stale'],
    [{ volSweepStaleSec: 25 * 3600 }, null],
    // Past the window but advancing: quiet up to the ceiling for the fleet's
    // size (36 h per 5000 live volumes), then it pages however it advances.
    [{ volSweepStaleSec: 71 * 3600, volSweepStallSec: 600, volSweepVolumes: 13_864 }, null],
    [{ volSweepStaleSec: 107 * 3600, volSweepStallSec: 600, volSweepVolumes: 13_864 }, null],
    [{ volSweepStaleSec: 109 * 3600, volSweepStallSec: 600, volSweepVolumes: 13_864 }, 'vol_sweep_stale'],
    [{ volSweepStaleSec: 37 * 3600, volSweepStallSec: 600, volSweepVolumes: 4000 }, 'vol_sweep_stale'],
    // No progress for 6 h past the window: stuck, at any size.
    [{ volSweepStaleSec: 71 * 3600, volSweepStallSec: 7 * 3600, volSweepVolumes: 13_864 }, 'vol_sweep_stale'],
    [{ volSweepStaleSec: 25 * 3600, volSweepStallSec: 25 * 3600, volSweepVolumes: 13_864 }, null],
    // Paused (prod 2026-10-31 to 11-01): the stale page names the pause, not a stall.
    [{ volSweepPausedSec: 30 * 3600, volSweepStaleSec: 115 * 3600, volSweepStallSec: 41 * 3600, volSweepVolumes: 13_864 }, 'vol_sweep_stale'],
    // Paused past H/6 with the sweep not stale yet: its own page.
    [{ volSweepPausedSec: 7 * 3600 }, 'vol_sweep_paused'],
    [{ volSweepPausedSec: 5 * 3600 }, null],
    [{ volCommitJsonLag: 3 }, 'vol_commit_json_lag'],
    [{ volSweepAborted: 2 }, 'vol_sweep_aborted'],
    [{ volMetaFlushLag: 1 }, 'vol_meta_flush_lag'],
    [{ volMetaLost: 1 }, 'vol_meta_lost'],
    [{ volObjectsMissing: 2 }, 'vol_object_missing'],
    [{ volFastAckPendingStale: 1 }, 'vol_fast_ack_pending_age'],
    [{ volFastAckLost: 1 }, 'vol_fast_ack_lost'],
  ];
  for (const [delta, key] of cases) {
    test(`${JSON.stringify(delta)} -> ${key ?? 'nothing'}`, () => {
      expect(evaluate({ ...zero, ...delta } as Metrics, cfg).map((a) => a.key)).toEqual(key ? [key] : []);
    });
  }
  test('a fenced mount is a warning on sight and critical once it has held past VOL_FENCED_CRIT_MIN', () => {
    const [seen] = evaluate({ ...zero, volFencedMounts: 1 } as Metrics, cfg);
    expect(seen!.severity).toBe('warning');
    const [held] = evaluate({ ...zero, volFencedMounts: 2, volFencedMountsLong: 1 } as Metrics, cfg);
    expect(held!.severity).toBe('critical');
    expect(held!.message).toContain(`1 for over ${VOL_FENCED_CRIT_MIN}m`);
  });
  test('a paused sweep\'s pages say it is paused, by whom, and how to undo it', () => {
    const detail = 'set by admin at 2026-10-31 01:44 UTC';
    const [stale] = evaluate({ ...zero, volSweepPausedSec: 30 * 3600, volSweepStaleSec: 115 * 3600, volSweepStallSec: 41 * 3600, volSweepVolumes: 13_864 } as Metrics,
      cfg, Number.MAX_SAFE_INTEGER, '', '', '', '', '', detail);
    expect(stale!.message).toContain('PAUSED');
    expect(stale!.message).toContain(detail);
    expect(stale!.message).toContain('DELETE /internal/admin/config/vol.gc.block_sweep_paused');
    expect(stale!.message).not.toContain('stuck');
    expect(stale!.count).toBe(115);
    const [paused] = evaluate({ ...zero, volSweepPausedSec: 7 * 3600 + 120 } as Metrics, cfg, Number.MAX_SAFE_INTEGER, '', '', '', '', '', detail);
    expect(paused!.message).toContain(detail);
    expect(paused!.message).toContain('global');
    // Counted in hours: still paused is not worse every tick.
    expect(paused!.count).toBe(7);
  });
  test('the aborted page carries the reasons', () => {
    const why = 'org_a: aborted, nothing deleted in this pass: maps/ab is referenced but missing';
    const [a] = evaluate({ ...zero, volSweepAborted: 1 } as Metrics, cfg, Number.MAX_SAFE_INTEGER, '', '', '', '', '', '', why);
    expect(a!.message).toContain(why);
    expect(a!.message).toContain('journalctl -u platinum-vol-sweep');
  });
});

// The literal `cfg` above must carry every key readConfig produces. When
// failedBuilds was added, cfg lacked buildFailThreshold, so `1 >= undefined`
// was false and the new check quietly evaluated to nothing — green tests for a
// dead alert. That is the same failure mode as the ramTightHosts cast bug: the
// test passed because it was not really exercising the thing.
test('the test config covers every key readConfig produces', () => {
  const missing = Object.keys(readConfig({})).filter(k => !(k in cfg));
  expect(missing).toEqual([]);
});

// ── The CP-froze fingerprint ────────────────────────────────────────────────
// On 2026-08-08 the control plane wedged at 19:02:34 and NOTHING paged for
// thirteen minutes — a customer found it. Every host-side check stayed green,
// correctly: the hosts were fine. The thing that was broken was the CP, and
// nothing watched that. status_samples is written by the CP's own 1-minute
// sampler, so its age is a direct liveness signal for the process.
import { evaluate as evalCp } from './alert-cron';

const cpBase = (over: Partial<Record<string, number>> = {}) => ({
  stuckProvisioning: 0, silentHosts: 0, queueBacklog: 0, failedCommands: 0, fullHosts: 0,
  ourDbConns: 0, hostErrorSpike: 0, cordonedOrDiskCrit: 0, diskCritical: 0,
  recurringFailure: 0, readyHosts: 3, hostVmLoss: 0, userFacingDenials: 0,
  fleetSlots: Number.POSITIVE_INFINITY, failedBuilds: 0, buildsWithoutHost: 0, cpSamplerStaleSec: 0, ...over,
}) as any;

test('THE INCIDENT: a wedged CP pages even though every host is healthy', () => {
  // 19:02:34 → 19:15:25 was 771s of silence with all three hosts fine.
  const keys = evalCp(cpBase({ cpSamplerStaleSec: 771 }), readConfig({}), Number.MAX_SAFE_INTEGER, [])
    .map((a: any) => a.key);
  expect(keys).toContain('cp_sampler_stale');
});

test('a normal sample cadence is silent', () => {
  for (const age of [0, 30, 61, 120]) {
    const keys = evalCp(cpBase({ cpSamplerStaleSec: age }), readConfig({}), Number.MAX_SAFE_INTEGER, [])
      .map((a: any) => a.key);
    expect(keys).not.toContain('cp_sampler_stale');
  }
});

test('one missed sample or a blue-green swap does NOT page', () => {
  // The sampler runs every 60s and a swap blips it. Paging on a single miss is
  // how a channel gets muted — 179s is still under the three-sample threshold.
  const keys = evalCp(cpBase({ cpSamplerStaleSec: 179 }), readConfig({}), Number.MAX_SAFE_INTEGER, [])
    .map((a: any) => a.key);
  expect(keys).not.toContain('cp_sampler_stale');
});

test('the boundary is three missed samples', () => {
  const at = (n: number) => evalCp(cpBase({ cpSamplerStaleSec: n }), readConfig({}), Number.MAX_SAFE_INTEGER, [])
    .map((a: any) => a.key).includes('cp_sampler_stale');
  expect(at(179)).toBe(false);
  expect(at(180)).toBe(true);
});

test('a fresh install with no samples is not an incident', () => {
  // The query returns 0 for an empty table; that must read as healthy, not as
  // "infinitely stale".
  const keys = evalCp(cpBase({ cpSamplerStaleSec: 0 }), readConfig({}), Number.MAX_SAFE_INTEGER, [])
    .map((a: any) => a.key);
  expect(keys).not.toContain('cp_sampler_stale');
});

test('it names the CP, not the fleet — the 2026-08-08 misdiagnosis', () => {
  // A night was lost reading host_silent as "the hosts died". The message has
  // to say the hosts are fine and point at the CP.
  const a = evalCp(cpBase({ cpSamplerStaleSec: 771 }), readConfig({}), Number.MAX_SAFE_INTEGER, [])
    .find((x: any) => x.key === 'cp_sampler_stale')!;
  expect(a.message).toMatch(/NOT the fleet/);
  expect(a.message).toMatch(/pool|mem/);
  expect(a.severity).toBe('critical');
});

// ── running sandboxes with no recent off-host copy (2026-08-13) ─────────────

describe('backup_stale', () => {
  test('ONE unprotected sandbox pages, and pages critical', () => {
    // Not a threshold-of-N check. The count is how many customers lose their
    // work the next time a host hard-resets, and the fleet does that every 7-10
    // days. Everything else on this page is recoverable; this is not.
    expect(evaluate({ ...zero, staleBackups: 0 }, cfg).map(a => a.key)).not.toContain('backup_stale');
    const a = evaluate({ ...zero, staleBackups: 1 }, cfg).find(x => x.key === 'backup_stale')!;
    expect(a.severity).toBe('critical');
    expect(a.count).toBe(1);
  });

  test('the page distinguishes itself from the backup deficit and NAMES the sandboxes', () => {
    // A responder who reads "backups are behind" will close it: backups ARE
    // behind, permanently and by design (measured demand 27-37/h per host vs
    // 14.6-33.7/h achieved). The message has to say this is not that.
    //
    // And it has to name the rows rather than hand over a query. PROD
    // 2026-08-16: ten firings, none naming anything. The two real sandboxes
    // behind the 13:33:56Z page (18.3 h and 17.5 h unprotected) had STOPPED by
    // 13:35 — two minutes later. The shipped SELECT also filters
    // state='running' AS IT IS NOW, so running it late returns nothing and a
    // TRUE page reads as a false one. A correct alert nobody can act on gets
    // learned as noise, which is how the eleventh one gets ignored too.
    const detail = 'sbx_01M03DFTGJ (host_64C8, 18.3h since last backup), sbx_01M03BCXMS (host_64C8, 17.5h since last backup)';
    const a = evaluate({ ...zero, staleBackups: 2 }, cfg, undefined, '', '', detail)
      .find(x => x.key === 'backup_stale')!;
    expect(a.message).toMatch(/not the backup deficit/i);
    expect(a.message).toContain(detail);
    expect(a.message).not.toMatch(/SELECT id, host_id/); // no stale-by-design query
  });

  test('a detail query that failed degrades to a usable page, not a lie', () => {
    // gather() returns '' for a check that failed or returned a malformed row.
    // The page must still fire — the exposure is real whether or not we could
    // name it — and must say the names are missing rather than print an empty
    // list that reads as "nothing is affected".
    const a = evaluate({ ...zero, staleBackups: 3 }, cfg, undefined, '', '', '')
      .find(x => x.key === 'backup_stale')!;
    expect(a.severity).toBe('critical');
    expect(a.count).toBe(3);
    expect(a.message).toMatch(/detail unavailable/);
  });

  test('the detail query and the count share ONE predicate', () => {
    // A body naming 3 boxes under a headline of 2 is worse than no body. The
    // two queries are the same WHERE clause; assert they stay that way rather
    // than trusting a comment.
    const src = readFileSync(join(import.meta.dir, 'alert-cron.ts'), 'utf8');
    const pred = /state = 'running' AND deleted_at IS NULL\s+AND runtime IN \$\{sql\(\[\.\.\.BACKUP_ELIGIBLE_RUNTIMES\]\)\}\s+AND backup_interval_min > 0\s+AND \(metadata->>'pool'\) IS DISTINCT FROM 'true'\s+AND NOT EXISTS \(SELECT 1 FROM volume_mounts rm WHERE rm\.sandbox_id = sandboxes\.id AND rm\.mount_path = '\/' AND rm\.unmounted_at IS NULL\)\s+AND GREATEST\(COALESCE\(last_backup_at, created_at\),\s+COALESCE\(started_at, created_at\)\) < now\(\) - make_interval\(mins =>\s+GREATEST\(/g;
    const hits = src.match(pred) ?? [];
    if (hits.length !== 2) {
      throw new Error(`expected the staleBackups count and staleBackupDetail to share one predicate, found ${hits.length} copies — they have drifted`);
    }
  });

  test('the detail query filters BEFORE its per-sandbox lateral (OFFSET 0 fence)', () => {
    // Unfenced, the planner joined the host_commands lateral first and the
    // root-volume anti-join after it: prod 2026-11-05, 3.9-12.7 s and 18.5k
    // pages per 2-minute run for a box the predicate then dropped. Fenced,
    // 2.95 ms. The fence is easy to "simplify" away; this pins it.
    const src = readFileSync(join(import.meta.dir, 'alert-cron.ts'), 'utf8');
    const detail = src.slice(src.indexOf("['staleBackupDetail'"));
    expect(detail).toMatch(/FROM \(SELECT \* FROM sandboxes\s+WHERE state = 'running'[\s\S]*?OFFSET 0\) sandboxes\s+LEFT JOIN LATERAL/);
  });

  test('MUTANT: the threshold is not an env knob', () => {
    // Every other number here is readConfig()-tunable. This one is derived from
    // measured achieved throughput, and a threshold you can tune from the
    // environment is a threshold that gets tuned until it stops firing.
    const src = readFileSync(join(import.meta.dir, 'alert-cron.ts'), 'utf8');
    expect(src).not.toMatch(/PT_ALERT_BACKUP_STALE/);
    expect(Object.keys(readConfig({}))).not.toContain('backupStaleMin');
    expect(BACKUP_STALE_MIN).toBe(360);
  });
});

// ── stuck stopping, 2026-09-15 ────────────────────────────────────────────────

test('a sandbox stuck in stopping pages, and the page says where to look', () => {
  const a = evaluate({ ...zero, stuckStopping: 4 } as Metrics, cfg);
  const hit = a.find((x) => x.key === 'stuck_stopping');
  expect(hit).toBeDefined();
  expect(hit!.severity).toBe('critical');
  expect(hit!.count).toBe(4);
  expect(hit!.message).toContain('409');
  expect(hit!.message).toContain('journalctl -u platinum-host-agent');
  // The command's own error text was the wrong lead on the day.
  expect(hit!.message).toContain("Do NOT read 'host-agent crash?'");
});

test('no sandbox stuck in stopping is silent', () => {
  expect(evaluate(zero, cfg).some((x) => x.key === 'stuck_stopping')).toBe(false);
});

describe('cp_root_disk — the control-plane node watches its own root filesystem', () => {
  const GiB = 1024 ** 3;
  const disk = (totalGb: number, freeGb: number) => ({ path: '/', totalBytes: totalGb * GiB, freeBytes: freeGb * GiB });

  test('the 2026-10-27 pt-cp state (17 GB, 394 MB free) is critical and names the node', () => {
    const [a] = cpRootDiskAlerts(disk(17, 0.385), 'pt-cp', {});
    expect(a.severity).toBe('critical');
    expect(a.key).toBe('cp_root_disk:pt-cp');
    expect(a.count).toBe(98);
    expect(a.message).toContain('pt-cp');
  });

  test('under 15% free warns; plenty free is silent', () => {
    expect(cpRootDiskAlerts(disk(100, 12), 'n', {})[0].severity).toBe('warning');
    expect(cpRootDiskAlerts(disk(100, 40), 'n', {})).toHaveLength(0);
  });

  test('under 8% free, or under the spool floor plus headroom, is critical', () => {
    expect(cpRootDiskAlerts(disk(100, 7), 'n', {})[0].severity).toBe('critical');
    // 12% of a small disk is still below 1.5 GiB: uploads are about to refuse.
    expect(cpRootDiskAlerts(disk(10, 1.2), 'n', {})[0].severity).toBe('critical');
  });

  test('thresholds are tunable and an unreadable disk raises nothing', () => {
    expect(cpRootDiskAlerts(disk(100, 20), 'n', { PT_ALERT_CP_DISK_WARN_FREE_PCT: '25' })).toHaveLength(1);
    expect(cpRootDiskAlerts(null, 'n', {})).toHaveLength(0);
  });
});

// The capacity plan (capacityPlan.ts). Prod 2026-11-02: the fleet's 7-day peak
// passed what it could place and nothing said "buy a host".
describe('capacity plan alerts', () => {
  const m = (over: Partial<Metrics>) => ({ ...zero, capacityHostsToBuy: 0, capacityCriticalPools: 0, capacityPlanAgeSec: 0, ...over }) as Metrics;
  const detail = 'eu-west: 3 × 240 vCPU / 377 GB RAM / 3500 GB disk for eu-west/general (capped 7-day RAM peak 2402 GB)';
  const run = (mm: Metrics, c = cfg) => evaluate(mm, c, 0, '', '', '', '', '', '', '', detail);

  test('hosts to buy → a warning that names the order', () => {
    const a = run(m({ capacityHostsToBuy: 3 })).find((x) => x.key === 'capacity_buy');
    expect(a).toMatchObject({ severity: 'warning', count: 3 });
    expect(a!.message).toContain('buy 3 host(s)');
    expect(a!.message).toContain('3 × 240 vCPU / 377 GB RAM');
  });

  test('a critical pool → critical, and it replaces the buy warning', () => {
    const alerts = run(m({ capacityHostsToBuy: 3, capacityCriticalPools: 1 }));
    expect(alerts.find((x) => x.key === 'capacity_critical')).toMatchObject({ severity: 'critical', count: 1 });
    expect(alerts.find((x) => x.key === 'capacity_buy')).toBeUndefined();
  });

  test('dev and staging fleets never page on the plan', () => {
    const alerts = run(m({ capacityHostsToBuy: 3, capacityCriticalPools: 1 }), { ...cfg, fleetCheckEnabled: false });
    expect(alerts.filter((x) => x.key.startsWith('capacity_'))).toEqual([]);
  });

  test('a plan older than 30 minutes → the planner is not running', () => {
    expect(run(m({ capacityPlanAgeSec: 1700 })).find((x) => x.key === 'capacity_plan_stale')).toBeUndefined();
    expect(run(m({ capacityPlanAgeSec: 3600 })).find((x) => x.key === 'capacity_plan_stale')).toMatchObject({ severity: 'warning', count: 60 });
  });

  test('nothing to buy, nothing critical, fresh plan → no capacity alert', () => {
    expect(run(m({})).filter((x) => x.key.startsWith('capacity_'))).toEqual([]);
  });
});

describe('runner controller alert', () => {
  const run = (age: number) => evaluate({ ...zero, runnerControllerAgeSec: age } as Metrics, cfg, 0, '', '', '', '', '', '', '', '')
    .find((x) => x.key === 'runner_controller_stale');
  test('a last pass over 10 minutes old → the controller stopped; no mark yet, or a fresh one → nothing', () => {
    expect(run(0)).toBeUndefined();
    expect(run(590)).toBeUndefined();
    expect(run(900)).toMatchObject({ severity: 'warning', count: 0 });
    // The age grows every tick while the controller stays down: counted in hours,
    // so the gate re-pages once per hour of growth, not on every 2-minute run.
    expect(run(2 * 3600 + 900)).toMatchObject({ count: 2 });
  });
});

describe('runner webhook silence alert', () => {
  const run = (sec: number, c = cfg) => evaluate({ ...zero, runnerWebhookSilentSec: sec } as Metrics, c, 0, '', '', '', '', '', '', '', '')
    .find((x) => x.key === 'runner_webhooks_silent');
  test('production pages on a silence past the floor', () => {
    expect(run(60 * 60 - 1)).toBeUndefined();
    expect(run(60 * 60)).toMatchObject({ severity: 'critical', count: 1 });
    expect(run(3 * 3600)).toMatchObject({ severity: 'critical', count: 3 });
  });
  test('dev/staging (runnerWebhookSilentCheckEnabled=false) never pages idle runner traffic', () => {
    expect(run(3 * 3600, { ...cfg, runnerWebhookSilentCheckEnabled: false })).toBeUndefined();
  });
  test('readConfig enables the runner webhook silence check only for production env', () => {
    expect(readConfig({ PT_ENV: 'production' }).runnerWebhookSilentCheckEnabled).toBe(true);
    expect(readConfig({ PT_SENTRY_ENV: 'production' }).runnerWebhookSilentCheckEnabled).toBe(true);
    expect(readConfig({ PT_ENV: 'staging' }).runnerWebhookSilentCheckEnabled).toBe(false);
    expect(readConfig({}).runnerWebhookSilentCheckEnabled).toBe(false);
    expect(readConfig({ PT_ALERT_RUNNER_WEBHOOK_SILENT_FORCE: '1' }).runnerWebhookSilentCheckEnabled).toBe(true);
  });
});

describe('runner queue p90 alert', () => {
  const run = (sec: number) => evaluate({ ...zero, runnerQueueP90Sec: sec } as Metrics, cfg, 0, '', '', '', '', '', '', '', '')
    .find((x) => x.key === 'runner_queue_p90');
  test('counts doublings over the threshold, so a wandering p90 is one incident', () => {
    expect(run(300)).toBeUndefined();
    expect(run(449)).toMatchObject({ count: 1 });
    expect(run(461)).toMatchObject({ count: 1 });
    expect(run(599)).toMatchObject({ count: 1 });
    expect(run(600)).toMatchObject({ count: 2 });
    expect(run(1300)).toMatchObject({ count: 3 });
    expect(run(449)!.message).toContain('449s');
  });
  test('an org at its runner cap is its own alert, naming the org and its numbers', () => {
    const a = evaluate({ ...zero, runnerOrgsAtCap: 1 } as Metrics, cfg, 0, '', '', '', '', '', '', '', '', '', 'org_k: 60/60 live runner VMs, 14 jobs waiting')
      .find((x) => x.key === 'runner_org_at_cap');
    expect(a).toMatchObject({ severity: 'warning', count: 1 });
    expect(a!.message).toContain('org_k: 60/60 live runner VMs, 14 jobs waiting');
  });
  test('the gate holds a wandering p90 and re-pages when it doubles', () => {
    const first = decideDeliveries([run(449)!], {}, 0);
    expect(first.send).toHaveLength(1);
    const again = decideDeliveries([run(461)!], first.next, 2 * 60_000);
    expect(again.send).toHaveLength(0);
    const doubled = decideDeliveries([run(700)!], again.next, 4 * 60_000);
    expect(doubled.send).toHaveLength(1);
  });
});

describe('edge route source (kortix-ai/platinum#3249)', () => {
  // Every prod host's edge answered previews from its own database until
  // 2026-11-11, because the CP signed no route hint. A PlanetScale reset then
  // hung two hosts' previews for 17 min. These pin the page for that drift.
  test('an edge that refuses the route hint is a warning, naming the fix', () => {
    const a = evaluate({ ...zero, edgeRoutesFromDb: 2, edgeRoutesDead: 0 } as any, cfg);
    const hit = a.find((x) => x.key === 'edge_routes_from_database');
    expect(hit?.severity).toBe('warning');
    expect(hit?.count).toBe(2);
    expect(hit?.message).toContain('EDGE_HMAC_SECRET');
    expect(a.find((x) => x.key === 'edge_routes_dead')).toBeUndefined();
  });
  test('refused hint and a dead database lookup is critical, and replaces the warning', () => {
    const a = evaluate({ ...zero, edgeRoutesFromDb: 1, edgeRoutesDead: 1 } as any, cfg);
    expect(a.find((x) => x.key === 'edge_routes_dead')?.severity).toBe('critical');
    expect(a.find((x) => x.key === 'edge_routes_from_database')).toBeUndefined();
  });
  test('a host edge failing real previews is critical, naming the host-side repair', () => {
    const a = evaluate({ ...zero, edgePreviewFailing: 1 } as any, cfg);
    const hit = a.find((x) => x.key === 'edge_preview_failing');
    expect(hit?.severity).toBe('critical');
    expect(hit?.message).toContain('platinum-edge-watchdog');
  });
  test('hosts on hints raise nothing', () => {
    const a = evaluate({ ...zero, edgeRoutesFromDb: 0, edgeRoutesDead: 0 } as any, cfg);
    expect(a.some((x) => x.key.startsWith('edge_routes'))).toBe(false);
  });
});

// guest_disk_full names why autogrow left a box full. Prod 2026-11-14: three boxes
// paged for hours with "at its cap, its host short of disk, autogrow off, or a grow
// that does not land"; each was an own-disk box under limits.disk_autogrow_max_gb = 0.
describe('guestDiskReason mirrors config.ts diskAutogrowMaxGb', () => {
  const box = (o: Partial<{ root: boolean; ownMaxGb: number | null; unsupported: boolean; diskGb: number }> = {}) =>
    ({ root: false, ownMaxGb: null, unsupported: false, diskGb: 80, ...o });
  test('an own disk under the fleet-wide 0 with no limit of its own: autogrow off, and says which knob', () => {
    expect(guestDiskReason(box(), 0, true)).toBe('autogrow off: limits.disk_autogrow_max_gb is 0 and the box set no limit of its own');
  });
  test("the box's own limit wins both ways", () => {
    expect(guestDiskReason(box({ ownMaxGb: 0 }), 200, true)).toBe('autogrow off: the box turned it off (diskAutogrow.maxGb 0)');
    expect(guestDiskReason(box({ ownMaxGb: 200 }), 0, true)).toBeNull();
    expect(guestDiskReason(box({ ownMaxGb: 80 }), 0, true)).toBe('at its autogrow cap of 80 GB');
  });
  test('the fleet limit is a cap once the disk reaches it', () => {
    expect(guestDiskReason(box({ diskGb: 100 }), 100, true)).toBe('at its autogrow cap of 100 GB');
    expect(guestDiskReason(box({ diskGb: 40 }), 100, true)).toBeNull();
  });
  test('a root volume follows limits.root_disk_autogrow; its plan cap is unknown here, so it says nothing', () => {
    expect(guestDiskReason(box({ root: true }), 0, false)).toBe('autogrow off: limits.root_disk_autogrow is false');
    expect(guestDiskReason(box({ root: true }), 0, true)).toBeNull();
  });
  test('a guest that cannot grow online says so first', () => {
    expect(guestDiskReason(box({ unsupported: true }), 0, true)).toBe('its guest cannot grow its filesystem online');
  });
});
