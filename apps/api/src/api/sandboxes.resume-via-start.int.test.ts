// flags.resume_via_start (api/sandboxes.ts servedAsResume): an API key's POST /v1/sandboxes/:id/resume of a
// stopped sandbox is served by /start's handler. Prod us-east 2026-12-25, the same box 1 s after a pause:
// /resume 327-329 ms, /start 181-194 ms (n=3 each); scripts/cp-roundtrips.ts counts 14 sequential database
// round trips before the host is asked against /start's 2.
//
// What a caller sees must not change but the time: each case runs on twin fixtures with the flag off (the old
// handler) and on, and the answers, the rows and the audit rows must be equal. With the flag on:
//   - a stopped box's resume takes /start's round trips, and is still audited as sandbox.resume;
//   - /resume's refusals stay its own (a failed start, a box being moved, a box in no state to resume);
//   - a box whose host is gone still goes /resume's own way (the async migrate, answering `migrating`);
//   - the host edge's auto-resume (a host key) never takes /start's handler.
//
// Run: cd apps/api && DATABASE_URL=... NODE_ENV=test bun test ./src/api/sandboxes.resume-via-start.int.test.ts

import { expect, beforeAll, afterAll, afterEach, describe, spyOn } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from '../test/factories';
import { roundTrips } from '../test/roundTrips';
import { __setConfigValueForTest, K } from '../config';
import { flushAudit } from '../audit';
import * as billing from '../billingGate';
import { prefetchSandboxStartOpening } from '../sandboxStartOpening';
import { sandboxesRoute } from './sandboxes';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '';
const hostIds: string[] = [];
const sbxIds: string[] = [];
let seq = 0;

// As server.ts mounts the route for an API key: auth, whose org-key branch sends the start opening (auth.ts
// prefetchSandboxStartOpening), then the route. `as` picks the caller.
let as: 'key' | 'host' | 'admin' = 'key';
let hostAuthId = '';
// Runs after auth, before the route: what changes between the opening's read and the handler.
let between: ((id: string) => Promise<void>) | null = null;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  if (as === 'host') {
    c.set('auth', { role: 'host', hostId: hostAuthId, orgId: 'org_admin', apiKeyId: 'k_host', scopes: ['host:*'] });
  } else if (as === 'admin') {
    c.set('auth', { role: 'admin', orgId: 'org_admin', apiKeyId: null, scopes: ['*'] });
  } else {
    c.set('auth', { role: 'org', orgId: ORG, orgRole: 'owner', apiKeyId: 'k_test', userId: null, scopes: ['*'] });
    prefetchSandboxStartOpening(c.req.raw, ORG);
  }
  if (between) await between(c.req.path.split('/')[3]!);
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));

const resume = async (id: string) => {
  const res = await app.request(`/v1/sandboxes/${id}/resume`, { method: 'POST' });
  return { status: res.status, body: await res.json() as any };
};
const setFlag = (on: boolean) => __setConfigValueForTest(K.RESUME_VIA_START, on);

const uniqFamily = () => `rvs-${process.pid}-${Date.now().toString(36)}-${seq++}`;
async function readyHost(family: string, o: { alive?: boolean; heartbeatAgoS?: number } = {}): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready' });
  hostIds.push(id);
  await pg!`
    UPDATE hosts SET
      cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000, gpu_total = 0,
      cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
      family = ${family}, region = 'test-dc', secret_policy_v = 0, proxy_reachable = true,
      public_ip = ${`198.51.100.${(hostIds.length % 200) + 20}`},
      last_heartbeat = ${o.alive === false ? pg!`now() - interval '10 minutes'` : pg!`now() - make_interval(secs => ${o.heartbeatAgoS ?? 0})`},
      metadata = jsonb_build_object('cpu_used_pct', 1, 'mem_used_pct', 1, 'load1', 0.5,
                                    's3Configured', true, 'dataRoot', '/var/platinum/data')
    WHERE id = ${id}`;
  return id;
}
// Re-asserted last before a request: a control plane sharing this database may probe the fixture hosts.
const arm = (hostId: string) => pg!`UPDATE hosts SET state = 'ready', proxy_reachable = true, last_heartbeat = now(),
  metadata = metadata - 'cordoned' WHERE id = ${hostId}`;

/** A stopped sandbox on `hostId` that ran before, with fresh, complete S3 stop-snap refs (a memory resume). */
async function stoppedSbx(hostId: string, state = 'stopped'): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId }, { state });
  sbxIds.push(id);
  const n = sbxIds.length;
  const generation = '1786663000123-0123456789abcdef0123456789abcdef';
  const prefix = `snapshots/vms/${id}/generations/${generation}`;
  await pg!`
    UPDATE sandboxes SET
      cpu = 1, ram_mb = 512, disk_gb = 2, region = 'test-dc', vsock_cid = ${970000 + n},
      internal_ip = ${`10.46.${(n >> 8) & 255}.${n & 255}`}, error_message = NULL,
      started_at = now() - interval '1 day', stopped_at = now() - interval '1 hour',
      snap_capture_token = ${`cmd_capture_${id}`}, snap_refs_capture_token = ${`cmd_capture_${id}`},
      snap_refs_bucket = 'platinum-test', snap_refs_generation = ${generation},
      snap_refs_rootfs_key = ${`${prefix}/rootfs.manifest`}, snap_refs_rootfs_size = 4096,
      snap_refs_mem_key = ${`${prefix}/memory.manifest`}, snap_refs_mem_size = 8192,
      snap_refs_sidecar_key = ${`${prefix}/sidecar.tar`}, snap_refs_sidecar_size = 1024,
      snap_refs_descriptor_key = ${`${prefix}/resume-v2.json`}, snap_refs_descriptor_etag = 'etag',
      snap_refs_uploaded_at = now() - interval '30 minutes'
    WHERE id = ${id}`;
  return id;
}

const hostAlloc = async (id: string) =>
  (await pg!`SELECT cpu_allocated AS cpu, ram_allocated_mb AS ram, disk_allocated_gb AS disk FROM hosts WHERE id = ${id}`)[0] as any;
const cmds = async (id: string) =>
  (await pg!`SELECT op, host_id, payload FROM host_commands WHERE sandbox_id = ${id} ORDER BY created_at`) as any[];
const rowOf = async (id: string) => (await pg!`SELECT state, host_id FROM sandboxes WHERE id = ${id}`)[0] as any;
const audits = async (id: string) => {
  await flushAudit();
  return (await pg!`SELECT action FROM audit_events WHERE resource_id = ${id} AND action LIKE 'sandbox.%' ORDER BY created_at`)
    .map((r: any) => r.action);
};

/** Stand-in host agent: every pending command on `hosts` done (migrateSandbox waits on its commands). */
function fakeAgent(hosts: string[]) {
  let stop = false;
  const loop = (async () => {
    while (!stop) {
      await pg!`UPDATE host_commands SET status = 'done', finished_at = now() WHERE host_id = ANY(${hosts}) AND status IN ('pending', 'running')`;
      await Bun.sleep(20);
    }
  })();
  return async () => { stop = true; await loop; };
}
async function waitUntil(what: string, fn: () => Promise<boolean>, ms = 4000): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await fn()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(25);
  }
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(8);
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
});

afterEach(() => {
  __setConfigValueForTest(K.RESUME_VIA_START, undefined);
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  as = 'key';
  between = null;
});

const vols: string[] = [];
afterAll(async () => {
  if (!pg) return;
  for (const v of vols) {
    await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`.catch(() => {});
    await pg`DELETE FROM volume_billing_intervals WHERE resource_id = ${v}`.catch(() => {});
    await pg`DELETE FROM volumes WHERE id = ${v}`.catch(() => {});
  }
  await pg`DELETE FROM audit_events WHERE resource_id = ANY(${sbxIds})`.catch(() => {});
  for (const id of sbxIds) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  for (const h of hostIds) {
    await pg`DELETE FROM host_commands WHERE host_id = ${h}`;
    await pg`DELETE FROM host_events WHERE host_id = ${h}`;
    await pg`DELETE FROM hosts WHERE id = ${h}`;
  }
  if (TPL) await pg`DELETE FROM templates WHERE id = ${TPL}`;
  if (ORG) await cleanupOrg(pg, ORG);
  await pg.end();
});

describe('a stopped box: /start\'s round trips, /resume\'s answer', () => {
  dbTest('the same answer, command and rows, audited as sandbox.resume, in 2 round trips before the host is asked instead of 14', async () => {
    const out: Record<string, any> = {};
    for (const on of [false, true]) {
      setFlag(on);
      const host = await readyHost(uniqFamily());
      const id = await stoppedSbx(host);
      await arm(host);
      const { result, rt, stmts } = await roundTrips(() => resume(id));
      const c = await cmds(id);
      out[String(on)] = {
        status: result.status, body: { ...result.body, id: result.body.id === id, host_id: result.body.host_id === host },
        row: { ...(await rowOf(id)), host_id: (await rowOf(id)).host_id === host },
        cmds: c.map((x) => ({ op: x.op, host: x.host_id === host, snapRefs: !!x.payload?.snapRefs, runtime: x.payload?.runtime, orgId: x.payload?.orgId === ORG })),
        audits: await audits(id),
        rt, stmts: stmts.length,
      };
    }
    const { rt: rtOff, stmts: _a, ...off } = out.false;
    const { rt: rtOn, stmts: _b, ...on } = out.true;
    expect(off).toEqual({
      status: 200, body: { id: true, state: 'starting', host_id: true },
      row: { state: 'starting', host_id: true },
      cmds: [{ op: 'sandbox.start', host: true, snapRefs: true, runtime: 'microvm', orgId: true }],
      audits: ['sandbox.resume'],
    });
    expect(on).toEqual(off);
    // The old handler's 14 (scripts/cp-roundtrips.ts resume): the audit row is awaited here as well, before the
    // answer, so each count is one more than the count to the host's command.
    expect(rtOff).toBeGreaterThanOrEqual(12);
    expect(rtOn).toBeLessThanOrEqual(3);
  });

  dbTest('an org override turns it on for one org with the flag off', async () => {
    __setConfigValueForTest(K.ORG_OVERRIDES, { [ORG]: { resumeViaStart: true } });
    const host = await readyHost(uniqFamily());
    const id = await stoppedSbx(host);
    await arm(host);
    const { result, rt } = await roundTrips(() => resume(id));
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ id, state: 'starting', host_id: host });
    expect(rt).toBeLessThanOrEqual(3);
    expect(await audits(id)).toEqual(['sandbox.resume']);
  });
});

describe('/resume\'s refusals stay its own', () => {
  // A failed start that ran before: /start retries it, /resume refuses it. A box being moved, provisioning or
  // failed: /start's words differ. Each answer and the queued commands must match the old handler's.
  for (const state of ['failed-start', 'migrating', 'provisioning', 'failed']) {
    dbTest(`a box in ${state}`, async () => {
      const out: Record<string, any> = {};
      for (const on of [false, true]) {
        setFlag(on);
        const host = await readyHost(uniqFamily());
        const id = await stoppedSbx(host, state);
        await arm(host);
        const r = await resume(id);
        out[String(on)] = { status: r.status, body: r.body, cmds: (await cmds(id)).map((x) => x.op), state: (await rowOf(id)).state };
      }
      expect(out.false.status).toBe(409);
      expect(out.false.cmds).toEqual([]);
      expect(out.true).toEqual(out.false);
    });
  }

  dbTest('a start that fails on a guest-address refusal while it is read: /resume reads again and does not start it there', async () => {
    const out: Record<string, any> = {};
    for (const on of [false, true]) {
      setFlag(on);
      const fam = uniqFamily();
      const host = await readyHost(fam);
      await readyHost(fam);
      const id = await stoppedSbx(host, 'starting');
      await pg!`UPDATE sandboxes SET snap_refs_rootfs_key = NULL, snap_refs_mem_key = NULL WHERE id = ${id}`;
      await arm(host);
      // The opening (flag on) read 'starting'; the host refused that start (its guest address is taken), and the
      // completion put the box back to stopped with the refusal, before the handler asks to join it.
      between = async () => {
        await Bun.sleep(40);
        await pg!`UPDATE sandboxes SET state = 'stopped', error_message = 'guest IP 10.46.0.1 is already reserved on this host (refusing to double-allocate)' WHERE id = ${id}`;
      };
      const r = await resume(id);
      between = null;
      out[String(on)] = { status: r.status, body: r.body, cmds: (await cmds(id)).map((x) => x.op), state: (await rowOf(id)).state };
    }
    expect(out.false.status).toBe(503);
    expect(out.false.cmds).toEqual([]);
    expect(out.true).toEqual(out.false);
  });

  dbTest('a start that gives its claim back while it is read: /resume reads again and refuses the failed start', async () => {
    const out: Record<string, any> = {};
    for (const on of [false, true]) {
      setFlag(on);
      const host = await readyHost(uniqFamily());
      const id = await stoppedSbx(host, 'starting');
      await arm(host);
      // The opening (flag on) read 'starting'; the start it saw fails before the handler asks to join it.
      between = async () => { await Bun.sleep(40); await pg!`UPDATE sandboxes SET state = 'failed-start' WHERE id = ${id}`; };
      const r = await resume(id);
      between = null;
      out[String(on)] = { status: r.status, body: r.body, cmds: (await cmds(id)).map((x) => x.op), state: (await rowOf(id)).state };
    }
    expect(out.false).toMatchObject({ status: 409, body: { code: 'sandbox_not_paused', state: 'failed-start' }, cmds: [], state: 'failed-start' });
    expect(out.true).toEqual(out.false);
  });

  dbTest('the credit refusal says resume', async () => {
    const gate = spyOn(billing, 'creditGateBlockReason').mockImplementation(async () => 'insufficient_credits');
    try {
      const out: Record<string, any> = {};
      for (const on of [false, true]) {
        setFlag(on);
        const host = await readyHost(uniqFamily());
        const id = await stoppedSbx(host);
        await arm(host);
        const r = await resume(id);
        out[String(on)] = { status: r.status, body: r.body, cmds: (await cmds(id)).map((x) => x.op), state: (await rowOf(id)).state };
      }
      expect(out.false).toEqual({
        status: 402, body: { error: 'insufficient credits — add credits to resume sandboxes', code: 'insufficient_credits' },
        cmds: [], state: 'stopped',
      });
      expect(out.true).toEqual(out.false);
    } finally { gate.mockRestore(); }
  });

  dbTest('a running box answers running, as before', async () => {
    const out: Record<string, any> = {};
    for (const on of [false, true]) {
      setFlag(on);
      const host = await readyHost(uniqFamily());
      const id = await stoppedSbx(host, 'running');
      await arm(host);
      const r = await resume(id);
      out[String(on)] = { status: r.status, body: { ...r.body, id: r.body.id === id, host_id: r.body.host_id === host }, cmds: (await cmds(id)).length };
    }
    expect(out.false).toEqual({ status: 200, body: { id: true, state: 'running', host_id: true }, cmds: 0 });
    expect(out.true).toEqual(out.false);
  });
});

describe('what /start would do differently goes /resume\'s own way', () => {
  dbTest('a box whose host is gone is moved by /resume\'s async migrate and answers migrating', async () => {
    for (const on of [false, true]) {
      setFlag(on);
      const fam = uniqFamily();
      const src = await readyHost(fam, { alive: false });
      const tgt = await readyHost(fam);
      const id = await stoppedSbx(src);
      const agent = fakeAgent([src, tgt]);
      try {
        await arm(tgt);
        const r = await resume(id);
        expect({ on, status: r.status, body: r.body }).toEqual({ on, status: 200, body: { id, state: 'migrating', host_id: tgt } });
        await waitUntil('the start to be queued on the target', async () => {
          const row = await rowOf(id);
          return row?.host_id === tgt && row.state === 'starting' && (await cmds(id)).some((x) => x.op === 'sandbox.start' && x.host_id === tgt);
        });
        // Booked once, by /resume's own placement: nothing /start's handler took before handing it back is left.
        await Bun.sleep(150);
        expect(await hostAlloc(tgt)).toMatchObject({ cpu: 1, ram: 512, disk: 2 });
        expect(await hostAlloc(src)).toMatchObject({ cpu: 0, ram: 0, disk: 0 });
        expect(await audits(id)).toEqual(['sandbox.resume']);
      } finally { await agent(); }
    }
  });
});

describe('a box /resume would not start on its host, as it is', () => {
  // /start's own checks on the host differ: it relocates only a box with off-host refs, and calls a host alive
  // for 60 s without a heartbeat where /resume calls it gone after 30.
  dbTest('no off-host snapshot and a live neighbour on its guest address: /resume\'s refusal, nothing queued', async () => {
    const out: Record<string, any> = {};
    for (const on of [false, true]) {
      setFlag(on);
      const fam = uniqFamily();
      const src = await readyHost(fam);
      const tgt = await readyHost(fam);
      const id = await stoppedSbx(src);
      await pg!`UPDATE sandboxes SET snap_refs_rootfs_key = NULL, snap_refs_mem_key = NULL WHERE id = ${id}`;
      const nb = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: src }, { state: 'running' });
      sbxIds.push(nb);
      await pg!`UPDATE sandboxes SET internal_ip = (SELECT internal_ip FROM sandboxes WHERE id = ${id}), vsock_cid = vsock_cid + 500000 WHERE id = ${nb}`;
      await arm(src); await arm(tgt);
      const r = await resume(id);
      out[String(on)] = { status: r.status, body: r.body, cmds: (await cmds(id)).map((x) => x.op), state: (await rowOf(id)).state,
        tgt: await hostAlloc(tgt) };
    }
    expect(out.false.status).toBe(503);
    expect(out.false.cmds).toEqual([]);
    expect(out.true).toEqual(out.false);
  });

  dbTest('a source whose last heartbeat is 45 s old: moved by /resume\'s migrate, answering migrating', async () => {
    for (const on of [false, true]) {
      setFlag(on);
      const fam = uniqFamily();
      const src = await readyHost(fam, { heartbeatAgoS: 45 });
      const tgt = await readyHost(fam);
      const id = await stoppedSbx(src);
      const agent = fakeAgent([tgt]);
      try {
        await arm(tgt);
        const r = await resume(id);
        expect({ on, status: r.status, body: r.body }).toEqual({ on, status: 200, body: { id, state: 'migrating', host_id: tgt } });
      } finally { await agent(); }
    }
  });

  dbTest('a root-volume box of an org at its pool: /resume\'s pool refusal, before its root-volume start', async () => {
    const out: Record<string, any> = {};
    for (const on of [false, true]) {
      setFlag(on);
      __setConfigValueForTest(K.ORG_OVERRIDES, { [ORG]: { maxTotalCpu: 1 } });
      const host = await readyHost(uniqFamily());
      const busy = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: host }, { state: 'running' });
      sbxIds.push(busy);
      await pg!`UPDATE sandboxes SET cpu = 1, vsock_cid = vsock_cid + 700000, internal_ip = ${`10.98.0.${sbxIds.length}`} WHERE id = ${busy}`;
      const id = await stoppedSbx(host);
      const vol = `vol_rvs_${process.pid}_${Date.now().toString(36)}_${on}`;
      await pg!`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, gateway_host_id, vol_format, commit_seq, mount_path)
                VALUES (${vol}, ${ORG}, ${vol}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${'a'.repeat(64)}, ${host}, 1, 1, '/')`;
      await pg!`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path, read_only, exclusive, state, created_at, updated_at)
                VALUES (${'vm_' + vol}, ${vol}, ${ORG}, ${id}, ${host}, '/', '', false, false, 'mounted', now(), now())`;
      vols.push(vol);
      // A host that serves the volume, so the only thing between this resume and its root-volume start is the pool.
      await pg!`UPDATE hosts SET vol_v = 3, vol_config_fingerprint = ${'a'.repeat(64)} WHERE id = ${host}`;
      await arm(host);
      const r = await resume(id);
      out[String(on)] = { status: r.status, body: r.body, state: (await rowOf(id)).state, cmds: (await cmds(id)).length };
      await pg!`UPDATE sandboxes SET state = 'stopped' WHERE id = ${busy}`;
    }
    expect(out.false).toMatchObject({ status: 429, body: { code: 'pool_exceeded' }, state: 'stopped', cmds: 0 });
    expect(out.true).toEqual(out.false);
  });
});

describe('a hot-paused box (hotPause.ts)', () => {
  dbTest('resumes /resume\'s resident way: its room is still booked, nothing is booked twice', async () => {
    const out: Record<string, any> = {};
    for (const on of [false, true]) {
      setFlag(on);
      const host = await readyHost(uniqFamily());
      const id = await stoppedSbx(host);
      await pg!`UPDATE sandboxes SET hot_paused_until = now() + interval '60 seconds' WHERE id = ${id}`;
      await pg!`UPDATE hosts SET cpu_allocated = 1, ram_allocated_mb = 512, disk_allocated_gb = 2 WHERE id = ${host}`;
      await arm(host);
      const r = await resume(id);
      out[String(on)] = { status: r.status, body: { ...r.body, id: r.body.id === id, host_id: r.body.host_id === host },
        cmds: (await cmds(id)).map((x) => x.op), alloc: await hostAlloc(host), audits: await audits(id) };
    }
    expect(out.false).toMatchObject({ status: 200, body: { state: 'starting' }, cmds: ['sandbox.start'], alloc: { cpu: 1, ram: 512, disk: 2 } });
    expect(out.true).toEqual(out.false);
  });
});

describe('stricter where /start is, on purpose', () => {
  dbTest('a memory fork still pinning the stop image: 409 memory_fork_in_progress, nothing queued', async () => {
    setFlag(true);
    const host = await readyHost(uniqFamily());
    const id = await stoppedSbx(host);
    const fk = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: host }, { state: 'resuming' });
    sbxIds.push(fk);
    await pg!`UPDATE sandboxes SET forked_from_id = ${id}, metadata = coalesce(metadata, '{}'::jsonb) || '{"memoryClone":"true"}'::jsonb,
      created_at = now(), vsock_cid = vsock_cid + 600000, internal_ip = ${`10.99.0.${sbxIds.length}`} WHERE id = ${fk}`;
    await arm(host);
    const r = await resume(id);
    expect({ status: r.status, code: r.body.code }).toEqual({ status: 409, code: 'memory_fork_in_progress' });
    expect(await cmds(id)).toEqual([]);
    expect((await rowOf(id)).state).toBe('stopped');
  });
});

describe('who never takes /start\'s handler', () => {
  dbTest('an operator acting across orgs (ADMIN_TOKEN): /resume\'s own handler, its own round trips', async () => {
    setFlag(true);
    __setConfigValueForTest(K.ORG_OVERRIDES, { org_admin: { resumeViaStart: true } });
    const host = await readyHost(uniqFamily());
    const id = await stoppedSbx(host);
    await arm(host);
    as = 'admin';
    const { result, rt } = await roundTrips(() => resume(id));
    as = 'key';
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ id, state: 'starting', host_id: host });
    expect(rt).toBeGreaterThanOrEqual(10);
  });

  dbTest('the host edge\'s auto-resume: a box whose owner turned auto-resume off stays stopped', async () => {
    for (const on of [false, true]) {
      setFlag(on);
      __setConfigValueForTest(K.ORG_OVERRIDES, { org_admin: { resumeViaStart: true } });
      const host = await readyHost(uniqFamily());
      const id = await stoppedSbx(host);
      await pg!`UPDATE sandboxes SET auto_resume = false WHERE id = ${id}`;
      await arm(host);
      as = 'host'; hostAuthId = host;
      const r = await resume(id);
      as = 'key';
      expect({ on, status: r.status, code: r.body.code }).toEqual({ on, status: 403, code: 'auto_resume_disabled' });
      expect(await cmds(id)).toEqual([]);
      expect((await rowOf(id)).state).toBe('stopped');
    }
  });
});
