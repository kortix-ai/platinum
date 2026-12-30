// A whole deploy, for integration tests: the real /v1/apps, /v1/templates and
// /v1/sandboxes routes, queue and proxy over a real Postgres, with the two
// things a test machine has not got stood in for:
//
//   the host agent   picks host_commands off the queue and writes the outcome a
//                    real one reports (a built template, a running VM, a stop);
//   the host edge    a TCP server on the host's address that checks the signed
//                    route hint, wakes a stopped VM through /resume when the
//                    hint allows it, and answers as the app in that VM would;
//   the guest agent  for the release command, which it "runs" as releaseCmds says,
//                    for what it and its image can do (caps), and for whether an app
//                    that is not asked over HTTP is well (inside).
//
// So nothing here proves a build or a boot. It proves what the control plane
// asks for, in what order, and what it does with every answer.
import { Hono } from 'hono';
import { cleanupOrg, makeOrg } from '../test/factories';
import { intPg } from '../test/integration';

process.env.PT_SECRETS_KEY ||= '0'.repeat(64);
process.env.EDGE_HINT_SECRET ||= 'apps-rig-hint-secret';
process.env.PT_SBX_DOMAIN ||= 'sbx.test';
// The git server a test deploys from is on loopback (webhookEmitter.ts reads this at load).
process.env.PT_WEBHOOK_ALLOW_PRIVATE ||= '1';

type Pg = ReturnType<typeof intPg>;
export type BuildPlan = { ms?: number; fail?: string; log?: string };
/** What the app in a VM answers, by the RELEASE variable of its environment ('*' = any). */
export type AppPlan = { status?: number; down?: boolean; hang?: boolean; /** The one port it listens on. */ on?: number };
/** What a release command does, by the command joined with spaces ('*' = any). */
export type ReleaseCmdPlan = { exit?: number; out?: string; err?: string; throws?: string; until?: Promise<unknown> };

export class Rig {
  org = '';
  host = `host_apps_${process.pid}_${Math.random().toString(36).slice(2, 7)}`;
  /** Hosts beside the first (addHost), those that take no new VM, and those that have gone silent (loseHost). */
  more: string[] = [];
  full = new Set<string>();
  dark = new Set<string>();
  builds = new Map<string, BuildPlan>();
  answers = new Map<string, AppPlan>();
  /** VMs do not finish booting while this is set. */
  holdBoots = false;
  /** Deleted VMs do not end while this is set: their host does not get to it, or says that it could not. */
  holdDeletes: boolean | 'failed' = false;
  /** What becomes of a new VM on a host: it runs, or never does, as the image cannot be fetched there or never is, or its agent does not answer; or it ran, and ended before anybody looked. */
  boot: (host: string, vm: string) => 'runs' | 'no image' | 'fetching' | 'no agent' | 'ran' = () => 'runs';
  /** What each build was sent, by template. */
  built = new Map<string, any>();
  releaseCmds = new Map<string, ReleaseCmdPlan>();
  /** What the agent in a VM says it and its image can do; an error: it does not answer. */
  caps: string[] | Error = ['vol1', 'vol1.nodefs', 'vol1.await'];
  /** What it says of an app that is not asked over HTTP, and each time it was asked. */
  inside: import('./health').Inside = { is: 'well' };
  looks: { sandboxId: string; health: import('./health').Health }[] = [];
  /** Release commands run, oldest first. */
  ran: { sandboxId: string; cmd: string[] }[] = [];
  /** What the host's edge answers for a VM it no longer has, whatever the hint says of it. */
  edgeSays = new Map<string, string>();
  /** Requests the edge served to a guest, newest last. */
  seen: { sandboxId: string; path: string; host: string | null; forwardedHost: string | null; received: Record<string, string>; body: string }[] = [];
  /** Every signed hint the edge was handed, newest last: may it wake the VM, and is the request activity. */
  hints: { sandboxId: string; state: string; autoResume: boolean | undefined; activity: string | null }[] = [];
  /** What each /resume the edge sent was answered, newest last. */
  wakes: { sandboxId: string; status: number; code: string | null }[] = [];
  /** What the app in a VM answers a path with, where no plan says. */
  answer: (sandboxId: string, req: Request) => number = () => 200;
  api!: Hono<{ Variables: { auth: any } }>;
  private edge!: ReturnType<typeof Bun.serve>;
  private guest: Partial<import('./platform').Platform> | null = null;
  /** Whether a program asked to end has. */
  ends: (sandboxId: string) => boolean | Promise<boolean> = () => true;
  /** The VMs whose program was asked, each time it was. */
  readonly asked: string[] = [];
  private agent: ReturnType<typeof setInterval> | null = null;
  private working: Promise<void> | null = null;
  private buildsStarted = new Map<string, number>();

  constructor(readonly pg: Pg) {}

  /** The host of an org: its row, its edge on `port`, its agent. Alone it serves a control plane that is another process (standInHost.fixture.ts). */
  async upHost(org: string, port = 0): Promise<void> {
    this.org = org;
    this.edge = Bun.serve({ port, hostname: '127.0.0.1', fetch: (req, srv) => this.serve(req, srv), idleTimeout: 60, websocket: { message(ws, m) { ws.send(m); } } });
    process.env.PT_EDGE_PORT = String(this.edge.port);
    const { K, setConfig } = await import('../config');
    const pg = this.pg;
    await pg`INSERT INTO credit_accounts (org_id, balance_micros, updated_at) VALUES (${this.org}, 1000000000000, now())`;
    await this.makeHost(this.host);
    await setConfig(K.ORG_OVERRIDES, { [this.org]: { tier: 'enterprise', apps: 20, templates: 2, inflight: 1000, maxTotalCpu: 100000, maxTotalRamMb: 100000000, maxTotalDiskGb: 10000000, spawnRatePerS: 1000, spawnBurst: 1000 } }, 'apps-rig');
    this.agent = setInterval(() => {
      this.working ??= this.work().catch((e) => console.error('[rig]', e)).finally(() => { this.working = null; });
    }, 40);
  }

  private makeHost = (id: string) => this.pg`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb, last_heartbeat, created_at, proxy_reachable, metadata)
    VALUES (${id}, 'fr-par', 'tz', '127.0.0.1', 'ready', 100000, 100000000, 10000000, now(), now(), true,
            ${this.pg.json({ s3Configured: true, cpu_used_pct: 1, mem_used_pct: 1, load1: 0, netPolicyV: 3 })})`;
  /** Another host, on the same edge. */
  async addHost(): Promise<string> {
    const id = `${this.host}_${this.more.length + 2}`;
    await this.makeHost(id);
    this.more.push(id);
    return id;
  }
  /** The host says nothing any more, for `forMs` by now, and the control plane has noticed that much. */
  async loseHost(id: string, forMs = 11 * 60_000): Promise<void> {
    this.dark.add(id);
    await this.working;
    await this.pg`UPDATE hosts SET state = 'lost', last_heartbeat = now() - ${`${forMs} milliseconds`}::interval WHERE id = ${id}`;
  }

  async up(): Promise<void> {
    await this.upHost(await makeOrg(this.pg));
    const { appsRoute } = await import('../api/apps');
    const { appProjectsRoute } = await import('../api/appProjects');
    const { appAlertsRoute } = await import('../api/observe/alerts');
    const { apiOnError } = await import('../apiOnError');
    const { K, setConfig } = await import('../config');
    await setConfig(K.APPS_ENABLED, true, 'apps-rig');
    this.api = new Hono();
    this.api.use('*', async (c, next) => { c.set('auth', { orgId: this.org, role: 'org', apiKeyId: null, userId: undefined }); await next(); });
    this.api.route('/projects', appProjectsRoute);
    this.api.route('/', appsRoute);
    this.api.route('/', appAlertsRoute);
    this.api.onError(apiOnError);
    const { __setAppsPlatformForTests } = await import('./worker');
    // On the platform itself, so that a test which stands in for more of it keeps this.
    const { platform } = await import('./platform');
    this.guest = { guestCaps: platform.guestCaps, programEnded: platform.programEnded, inside: platform.inside };
    platform.programEnded = async (id) => { this.asked.push(id); return this.ends(id); };
    platform.inside = async (sandboxId, health) => { this.looks.push({ sandboxId, health }); return this.inside; };
    platform.guestCaps = async () => { if (this.caps instanceof Error) throw this.caps; return this.caps; };
    __setAppsPlatformForTests({ runReleaseCmd: (id, cmd) => this.runReleaseCmd(id, cmd) });
  }

  async down(): Promise<void> {
    if (this.agent) clearInterval(this.agent);
    await this.working;
    if (this.guest) Object.assign((await import('./platform')).platform, this.guest);
    (await import('./worker')).__setAppsPlatformForTests(null);
    await this.edge?.stop(true);
    const { K, resetConfig } = await import('../config');
    const { flushAudit } = await import('../audit');
    await resetConfig(K.APPS_ENABLED, 'apps-rig').catch(() => {});
    await resetConfig(K.ORG_OVERRIDES, 'apps-rig').catch(() => {});
    await flushAudit();
    await this.pg.begin(async (t: any) => {
      await t`SET LOCAL session_replication_role = replica`;
      await t`DELETE FROM app_deployment_logs WHERE deployment_id IN (SELECT id FROM app_deployments WHERE org_id = ${this.org})`;
      await t`DELETE FROM app_site_files WHERE site_id IN (SELECT id FROM app_sites WHERE org_id = ${this.org})`;
      for (const tbl of ['app_runtime', 'app_vms', 'app_alert_events', 'app_alert_state']) await t`DELETE FROM ${t(tbl)} WHERE app_id IN (SELECT id FROM apps WHERE org_id = ${this.org})`;
      await t`DELETE FROM app_custom_domains WHERE org_id = ${this.org}`;
      for (const tbl of ['sandbox_billing_watermark', 'sandbox_idempotency_keys', 'billing_events']) {
        await t`DELETE FROM ${t(tbl)} WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${this.org})`;
      }
      await t`DELETE FROM host_commands WHERE host_id = ANY(${[this.host, ...this.more]})`;
      for (const tbl of ['app_deployments', 'app_sites', 'app_pull_requests', 'app_projects', 'app_log_targets', 'app_log_target_state', 'apps', 'sandbox_spawn_admissions', 'sandboxes', 'templates']) await t`DELETE FROM ${t(tbl)} WHERE org_id = ${this.org}`;
      await t`DELETE FROM host_recent_reservations WHERE host_id = ANY(${[this.host, ...this.more]})`;
      await t`DELETE FROM hosts WHERE id = ANY(${[this.host, ...this.more]})`;
      await t`DELETE FROM credit_accounts WHERE org_id = ${this.org}`;
    });
    await cleanupOrg(this.pg, this.org);
  }

  /** Each VM its own, as a host gives them: a stopped VM is not started where a running one has its address. */
  private address = () => `10.42.${(this.booted >> 8) & 255}.${this.booted++ & 255}`;
  private booted = 2;

  // ── the host agent ──────────────────────────────────────────────────────
  private async work(): Promise<void> {
    for (const host of [this.host, ...this.more]) if (!this.dark.has(host)) await this.workOn(host);
  }
  private async workOn(host: string): Promise<void> {
    const pg = this.pg;
    await pg`UPDATE hosts SET last_heartbeat = now(), state = ${this.full.has(host) ? 'draining' : 'ready'} WHERE id = ${host}`;
    const cmds = await pg`SELECT id, op, sandbox_id, payload FROM host_commands WHERE host_id = ${host} AND status IN ('pending', 'in_progress') ORDER BY created_at LIMIT 50`;
    for (const c of cmds) {
      const p = c.payload as any;
      const done = () => pg`UPDATE host_commands SET status = 'done', finished_at = now() WHERE id = ${c.id}`;
      if (c.op.startsWith('template.build_from')) {
        const plan = this.builds.get(p.image ?? p.repo ?? '') ?? this.builds.get('*') ?? {};
        const at = this.buildsStarted.get(c.id);
        if (at === undefined) {
          this.buildsStarted.set(c.id, Date.now());
          this.built.set(p.templateId, { op: c.op, ...p });
          // One organization makes every build of a test file, and past 30 the API starts one every 20 s
          // (api/templates.ts BUILD_START_PACE; templates.buildpace.test.ts holds it): each is given back here.
          (await import('../rateLimit')).rateRefund(`build-start:${this.org}`, 30);
          await pg`UPDATE templates SET build_logs = ${plan.log ?? `pulling ${p.image ?? p.repo}\n`} WHERE id = ${p.templateId} AND state = 'building'`;
          continue;
        }
        if (Date.now() - at < (plan.ms ?? 50)) continue;
        if (plan.fail) await pg`UPDATE templates SET state = 'failed', build_logs = ${`${plan.log ?? ''}\n\n[build failed] ${plan.fail}`} WHERE id = ${p.templateId} AND state = 'building'`;
        else await pg`UPDATE templates SET state = 'ready', manifest_s3_key = ${`templates/${p.templateId}/manifest.json`}, build_logs = build_logs || 'done' || chr(10) WHERE id = ${p.templateId} AND state = 'building'`;
        await done();
      } else if (c.op === 'sandbox.create') {
        if (this.holdBoots) continue;
        const what = this.boot(host, c.sandbox_id);
        if (what !== 'runs') { await this.bootsNot(host, c.id, c.sandbox_id, what); continue; }
        await pg`UPDATE sandboxes SET state = 'running', started_at = now(), internal_ip = ${this.address()} WHERE id = ${c.sandbox_id} AND state = 'provisioning'`;
        await done();
      } else if (c.op === 'sandbox.stop') {
        await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${c.sandbox_id} AND state = 'stopping'`;
        await done();
      } else if (c.op === 'sandbox.start') {
        await pg`UPDATE sandboxes SET state = 'running', started_at = now() WHERE id = ${c.sandbox_id} AND state = 'starting'`;
        await done();
      } else if (c.op === 'sandbox.delete') {
        if (this.holdDeletes === 'failed') await pg`UPDATE host_commands SET status = 'failed', finished_at = now() WHERE id = ${c.id}`;
        if (this.holdDeletes) continue;
        // DESTROY(apps-test-rig): what a host reports once a deleted VM has ended.
        await pg`UPDATE sandboxes SET state = 'deleted' WHERE id = ${c.sandbox_id} AND deleted_at IS NOT NULL`;
        await done();
      } else await done();
    }
  }

  /** A new VM that does not come to run on this host, as `boot` says. */
  private async bootsNot(host: string, commandId: string, sandboxId: string, what: ReturnType<Rig['boot']>): Promise<void> {
    if (what === 'ran') {
      await this.pg`UPDATE sandboxes SET state = 'failed-start', started_at = now() WHERE id = ${sandboxId} AND state = 'provisioning'`;
      await this.pg`UPDATE host_commands SET status = 'done', finished_at = now() WHERE id = ${commandId}`;
    }
    if (what !== 'no image' && what !== 'no agent') return;
    // What a real host posts (hosts/host-agent/cmd/host-agent/main.go), to the route it posts it to. The second is one the
    // platform boots once more on another host (reconciler.ts reconcileFailedColdBoots).
    const errorMessage = what === 'no image' ? 'template materialize failed: manifest: 403 Forbidden' : "in-VM agent didn't respond across 3 boot attempts";
    await this.pg`UPDATE host_commands SET status = 'in_progress' WHERE id = ${commandId}`;
    const { hostsRoute } = await import('../api/hosts');
    const { loopback } = await import('./loopback');
    const r = await loopback(hostsRoute, { role: 'host', hostId: host, orgId: 'org_admin', apiKeyId: 'key_rig' } as any, 'POST', `/${host}/commands/complete`,
      { body: { commandId, status: 'failed', errorMessage, sandboxStateUpdate: { sandboxId, state: 'failed-start', errorMessage } } });
    if (r.status >= 400) throw new Error(`the host's answer: ${r.status} ${JSON.stringify(r.body)}`);
  }

  // ── the guest agent, for the release command ────────────────────────────
  async runReleaseCmd(sandboxId: string, cmd: string[]) {
    this.ran.push({ sandboxId, cmd });
    const plan = this.releaseCmds.get(cmd.join(' ')) ?? this.releaseCmds.get('*') ?? {};
    await plan.until;
    if (plan.throws) throw new Error(plan.throws);
    return { exitCode: plan.exit ?? 0, stdout: plan.out ?? `ran ${cmd.join(' ')}\n`, stderr: plan.err ?? '', error: null };
  }

  // ── the host edge, and the app behind it ────────────────────────────────
  private async serve(req: Request, srv: ReturnType<typeof Bun.serve>): Promise<Response> {
    const { decodeRouteHint } = await import('../../../edge/src/routeHint');
    const { buildForwardHeaders } = await import('../../../edge/src/forwardHeaders');
    const { parseSandboxHost } = await import('../../../edge/src/sandboxHost');
    const refuse = (why: string, status = 404) => new Response(why, { status, headers: { 'x-pt-edge-verdict': why } });
    const host = req.headers.get('host') ?? '';
    const parsed = parseSandboxHost(host);
    if (!parsed) return refuse('host-format');
    const hint = await decodeRouteHint(req.headers.get('x-pt-route'), req.headers.get('x-pt-route-sig'), parsed.shortId, { secret: process.env.EDGE_HINT_SECRET! });
    if (!hint) return refuse('no-such-sandbox');
    if (!hint.ports?.includes(parsed.port)) return refuse('port-not-exposed');
    const says = this.edgeSays.get(hint.id);
    if (says) return refuse(says, says.startsWith('upstream-') ? 502 : 404);
    const state = hint.state ?? 'running';
    this.hints.push({ sandboxId: hint.id, state, autoResume: hint.autoResume, activity: req.headers.get('x-pt-activity') });
    if (state !== 'running') {
      // As the host edge does (apps/edge/src/previewGate.ts, autoResume.ts): a
      // stopped VM whose hint allows it is woken by the control plane's /resume.
      if (hint.autoResume === false || !['stopped', 'archived'].includes(state)) return refuse('sandbox-not-running', 503);
      if ((await this.resume(hint.id)).status >= 400) return refuse('not-running');
      await this.until('the VM to wake', async () => (await this.pg`SELECT state FROM sandboxes WHERE id = ${hint.id}`)[0]?.state === 'running');
    }
    const [s] = await this.pg`SELECT env_vars, state, host_id FROM sandboxes WHERE id = ${hint.id}`;
    if (this.dark.has(s?.host_id)) return refuse('upstream-unreachable', 502);
    const plan = this.answers.get(String((s?.env_vars as any)?.RELEASE ?? '')) ?? this.answers.get('*') ?? {};
    if (plan.down || (plan.on && plan.on !== parsed.port)) return refuse('upstream-unreachable', 502);
    if (plan.hang) await Bun.sleep(30_000);
    const fwd = buildForwardHeaders(req.headers, hint.publicHost ?? host, parsed, '203.0.113.9');
    // received: the headers as the control plane sent them, before this edge's own stripping.
    this.seen.push({ sandboxId: hint.id, path: new URL(req.url).pathname, host: fwd.get('host'), forwardedHost: fwd.get('x-forwarded-host'), received: Object.fromEntries(req.headers), body: req.body ? await req.text() : '' });
    // The app echoes what a WebSocket sends it.
    if (req.headers.get('upgrade') && srv.upgrade(req, { data: undefined })) return undefined as unknown as Response;
    return new Response(`sandbox ${hint.id}`, { status: plan.status ?? this.answer(hint.id, req), headers: { 'x-pt-edge-served': '1' } });
  }

  /** A call to /v1/sandboxes as the organization's owner makes it. */
  async sandbox(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
    const { sandboxesRoute } = await import('../api/sandboxes');
    const { loopback } = await import('./loopback');
    return loopback(sandboxesRoute, { orgId: this.org, role: 'org', apiKeyId: null, orgRole: 'owner', scopes: ['*'] } as any, method, path, { body });
  }
  /** A call to /v1/sandboxes as the edge makes it, with its host's key. */
  async asEdge(method: string, path: string): Promise<{ status: number; body: any }> {
    const { sandboxesRoute } = await import('../api/sandboxes');
    const { loopback } = await import('./loopback');
    return loopback(sandboxesRoute, { role: 'host', hostId: this.host, orgId: 'org_admin', apiKeyId: 'key_rig' } as any, method, path);
  }
  /** Run `during` while something this process does waits for `table`, then let it go on. Answers what `work` did. */
  async whileWaitingFor<T>(table: string, work: () => Promise<T>, during: () => Promise<void>): Promise<T> {
    const held = await this.pg.reserve();
    try {
      await held`BEGIN`;
      await held.unsafe(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
      const working = work();
      await this.until(`something to wait for ${table}`, async () => (await this.pg`SELECT 1 FROM pg_locks WHERE relation = ${table}::regclass AND NOT granted`).length > 0);
      await during();
      await held`COMMIT`;
      return await working;
    } finally { await held`ROLLBACK`.catch(() => {}); held.release(); }
  }
  /** The edge's POST /v1/sandboxes/:id/resume. */
  async resume(id: string): Promise<{ status: number; body: any }> {
    const r = await this.asEdge('POST', `/${id}/resume`);
    this.wakes.push({ sandboxId: id, status: r.status, code: r.body?.code ?? null });
    return r;
  }

  // ── what a test does ────────────────────────────────────────────────────
  async call(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
    const r = await this.api.request(path, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: r.status, body: await r.json().catch(() => null) };
  }
  slug = () => `rig-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  /** An app whose releases are told apart by their RELEASE variable. */
  async create(image: string, release: string, extra: Record<string, unknown> = {}): Promise<{ id: string; slug: string; d: string }> {
    const slug = this.slug();
    const r = await this.call('POST', '/', { slug, port: 8080, source: { kind: 'image', image }, runtime_env: { RELEASE: { value: release } }, ...extra });
    if (r.status !== 201) throw new Error(`create: ${r.status} ${JSON.stringify(r.body)}`);
    return { id: r.body.id, slug, d: r.body.deployment.id };
  }
  /** An app with a release command, set in the database, deployed for the first time. */
  async createWithCmd(image: string, release: string, cmd: string[], extra: Record<string, unknown> = {}): Promise<{ id: string; slug: string; d: string }> {
    const slug = this.slug();
    const r = await this.call('POST', '/', { slug, port: 8080, runtime_env: { RELEASE: { value: release } }, ...extra });
    if (r.status !== 201) throw new Error(`create: ${r.status} ${JSON.stringify(r.body)}`);
    await this.pg`UPDATE apps SET release_cmd = ${this.pg.json(cmd)} WHERE id = ${r.body.id}`;
    return { id: r.body.id, slug, d: await this.deploy(r.body.id, image) };
  }
  async deploy(appId: string, image: string): Promise<string> {
    const r = await this.call('POST', `/${appId}/deploy`, { source: { kind: 'image', image } });
    if (!r.body?.deployment) throw new Error(`deploy: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body.deployment.id;
  }
  async release(id: string): Promise<any> { return (await this.pg`SELECT * FROM app_deployments WHERE id = ${id}`)[0]; }
  async app(id: string): Promise<any> { return (await this.pg`SELECT * FROM apps WHERE id = ${id}`)[0]; }
  /** VMs of this org that were not deleted. */
  async vms(): Promise<any[]> { return this.pg`SELECT id, state, template_id FROM sandboxes WHERE org_id = ${this.org} AND deleted_at IS NULL ORDER BY created_at`; }
  async templates(): Promise<any[]> { return this.pg`SELECT id, state FROM templates WHERE org_id = ${this.org} AND state <> 'deprecated' ORDER BY created_at`; }
  /** A visitor's request to the app's URL, through the control plane's proxy. */
  async visit(slug: string): Promise<{ status: number; body: string }> {
    const { appHost } = await import('../appDomain');
    return this.get(appHost(slug));
  }
  /** A request to a VM's own preview URL. */
  preview = (vm: string) => this.get(`8080-${vm.replace(/^sbx_/, '').toLowerCase()}.${process.env.PT_SBX_DOMAIN}`);
  private async get(host: string): Promise<{ status: number; body: string }> {
    const { proxySandboxRequest } = await import('../sandboxProxy');
    const r = await proxySandboxRequest(new Request(`http://${host}/`, { headers: { host } }));
    return { status: r.status, body: await r.text() };
  }
  /** Any request to the app's URL, through the control plane's proxy. */
  async request(slug: string, path = '/', init: RequestInit = {}): Promise<Response> {
    const { proxySandboxRequest } = await import('../sandboxProxy');
    const { appHost } = await import('../appDomain');
    const headers = new Headers(init.headers);
    headers.set('host', appHost(slug));
    return proxySandboxRequest(new Request(`http://${appHost(slug)}${path}`, { ...init, headers }));
  }
  async until<T>(what: string, look: () => Promise<T | false | null | undefined>, ms = 45_000): Promise<T> {
    const by = Date.now() + ms;
    for (;;) {
      const v = await look();
      if (v) return v;
      if (Date.now() > by) throw new Error(`timed out: ${what}`);
      await Bun.sleep(50);
    }
  }
  ended = (id: string, ms?: number) => this.until(`release ${id} to end`, async () => {
    const d = await this.release(id);
    return ['live', 'superseded', 'failed', 'cancelled'].includes(d.status) && d;
  }, ms);
  /** Every release of the app has given back all it must. */
  settled = (appId: string, ms?: number) => this.until('cleanup', async () =>
    (await this.pg`SELECT 1 FROM app_deployments WHERE app_id = ${appId} AND run_at IS NOT NULL`).length === 0, ms);
}

/** A control plane's WebSocket listener for app hosts, as server.ts upgrades them. The client cannot set Host, so the app's slug rides in the query. */
export async function serveAppSockets() {
  const p = await import('../sandboxProxy');
  const { appHost } = await import('../appDomain');
  return Bun.serve<import('../sandboxProxy').SandboxProxyWSData>({
    port: 0, hostname: '127.0.0.1',
    async fetch(req, srv) {
      const slug = new URL(req.url).searchParams.get('slug');
      if (!slug) return new Response('not a test socket', { status: 400 });
      const headers = new Headers(req.headers);
      const host = slug.includes('.') ? slug : appHost(slug); // or a custom domain
      headers.set('host', host);
      const r = await p.resolveSandboxWebSocketUpgrade(new Request(`http://${host}/ws`, { headers }));
      if (r.kind === 'response') return r.response;
      const up = await p.prepareSandboxProxyUpstream(r.data);
      if (!up.ok) { r.data.release?.(); return up.response; }
      return srv.upgrade(req, { data: r.data }) ? undefined : new Response('upgrade failed', { status: 500 });
    },
    websocket: {
      open(ws) { p.openSandboxProxyUpstream(ws); }, message(ws, m) { p.forwardSandboxProxyMessage(ws, m); },
      drain(ws) { p.drainSandboxProxy(ws); }, close(ws, code, reason) { p.closeSandboxProxyUpstream(ws, code, reason); },
    },
  });
}

export type AppSocket = { closed: null | { code: number; reason: string }; echo(m: string): Promise<void> };
/** Open a WebSocket to the app through that listener. `echo` proves it still reaches the app. */
export async function openAppSocket(port: number, slug: string, headers: Record<string, string> = {}): Promise<AppSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/?slug=${slug}`, { headers } as any);
  let last = '';
  const until = async (what: string, ok: () => boolean) => {
    for (const by = Date.now() + 5000; !ok();) {
      if (Date.now() > by || s.closed) throw new Error(`no ${what}; closed: ${JSON.stringify(s.closed)}`);
      await Bun.sleep(10);
    }
  };
  const s: AppSocket = { closed: null, echo: async (m) => { ws.send(m); await until(`echo of ${m}`, () => last === m); } };
  ws.onmessage = (e) => { last = String(e.data); };
  ws.onclose = (e) => { s.closed = { code: e.code, reason: e.reason }; };
  await until('open socket', () => ws.readyState === WebSocket.OPEN);
  return s;
}
