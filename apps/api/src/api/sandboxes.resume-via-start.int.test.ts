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
let as: 'key' | 'host' = 'key';
let hostAuthId = '';
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  if (as === 'host') {
    c.set('auth', { role: 'host', hostId: hostAuthId, orgId: 'org_admin', apiKeyId: 'k_host', scopes: ['host:*'] });
  } else {
    c.set('auth', { role: 'org', orgId: ORG, orgRole: 'owner', apiKeyId: 'k_test', userId: null, scopes: ['*'] });
    prefetchSandboxStartOpening(c.req.raw, ORG);
  }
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
async function readyHost(family: string, o: { alive?: boolean } = {}): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready' });
  hostIds.push(id);
  await pg!`
    UPDATE hosts SET
      cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000, gpu_total = 0,
      cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
      family = ${family}, region = 'test-dc', secret_policy_v = 0, proxy_reachable = true,
      public_ip = ${`198.51.100.${(hostIds.length % 200) + 20}`},
      last_heartbeat = ${o.alive === false ? pg!`now() - interval '10 minutes'` : pg!`now()`},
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
});

afterAll(async () => {
  if (!pg) return;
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
        // /start's own relocation is a fetch_snap it waits for, then a start; /resume's migrate queued its own.
        expect((await cmds(id)).map((x) => x.op)).toContain('sandbox.fetch_snap');
        expect(await audits(id)).toEqual(['sandbox.resume']);
      } finally { await agent(); }
    }
  });
});

describe('who never takes /start\'s handler', () => {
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
