// A control plane starts and knows none of the VMs that send it traces. How long does a request that needs the database,
// GET /v1/apps/:id through its real route, take while thousands of them come at once? The database is ROUND_TRIP_MS away,
// as one on another machine is; the telemetry process is not there, so every batch that was let in ends as a 503 of its own.
// Run: PT_INT_TELEMETRY_URL=… DATABASE_URL=… NODE_ENV=test bun src/api/otlpCold.bench.ts [VMs]
import postgres from 'postgres';
import { ulid } from 'ulid';

const quantile = (all: number[], q: number) => Math.round(10 * ([...all].sort((a, b) => a - b)[Math.min(all.length - 1, Math.floor(all.length * q))] ?? 0)) / 10;
const BEGIN_MS = 2_000, BODY = '{"resourceSpans":[]}';

if (process.argv[2] === 'send') {
  // Each VM sends its first batch within BEGIN_MS, and again when it is told to, as an SDK does, until it is known.
  const [, , , port] = process.argv, tokens = (await Bun.stdin.text()).split(','), took: number[] = [], waited: number[] = [];
  let told = 0;
  const t0 = performance.now();
  await Promise.all(tokens.map(async (token) => {
    await Bun.sleep(BEGIN_MS * Math.random());
    const began = performance.now();
    for (;;) {
      const r = await fetch(`http://127.0.0.1:${port}/v1/otlp/v1/traces`, { method: 'POST', body: BODY, headers: { 'content-type': 'application/json', 'x-platinum-trace-token': token } }), said: any = await r.json();
      // The telemetry process is away: whose VM it is was known by then.
      if (said.message === 'traces cannot be taken at the moment' || r.status === 200) break;
      if (r.status !== 503) throw new Error(`${r.status} ${JSON.stringify(said)}`);
      told++; await Bun.sleep(1000 * Number(r.headers.get('retry-after')));
    }
    took.push(performance.now() - t0); waited.push(performance.now() - began);
  }));
  console.log(JSON.stringify({ vms: took.length, told_to_come_back: told, // The time after which SDKs give a batch up.
    known_in_10s_pct: Math.round(1000 * waited.filter((ms) => ms < 10_000).length / waited.length) / 10, half_known_ms: Math.round(quantile(took, 0.5)), all_known_ms: Math.round(quantile(took, 1)) }));
  process.exit(0);
}

const VMS = Number(process.argv[2] ?? 3_000), ROUND_TRIP_MS = 6;
process.env.PT_SECRETS_KEY ||= '0'.repeat(64); process.env.EDGE_HINT_SECRET ||= 'otlp-bench-secret';
const direct = process.env.DATABASE_URL!, to = new URL(direct);
// Every byte to and from the database is late by half of a round trip, in its order.
const late = (send: (b: Buffer) => void) => (b: Uint8Array) => { const c = Buffer.from(b); setTimeout(() => send(c), ROUND_TRIP_MS / 2); };
const between = Bun.listen<{ up: Promise<{ write(b: Buffer): unknown; end(): unknown }> }>({ hostname: '127.0.0.1', port: 0, socket: {
  open(s) { s.data = { up: Bun.connect({ hostname: to.hostname, port: Number(to.port), socket: { data: (_u, b) => late((c) => s.write(c))(b), close: () => { s.end(); } } }) }; },
  data(s, b) { late((c) => { void s.data.up.then((u) => u.write(c)); })(b); },
  close(s) { void s.data.up.then((u) => u.end()); },
} });
process.env.DATABASE_URL = Object.assign(new URL(direct), { port: String(between.port) }).href;
const pg = postgres(direct, { max: 4 }) as any;
const { makeOrg, makeSandbox, makeTemplate, cleanupOrg } = await import('../test/factories');
const { K, setConfig, resetConfig } = await import('../config');
const { traceToken } = await import('../apps/traceToken');
const { testStore } = await import('../telemetry/testStore');
const store = await testStore(), template = await makeTemplate(pg), orgs: string[] = [], tokens: string[] = [];
let app = '';
try {
  const image = pg.json({ kind: 'image', image: 'web:1' });
  for (let i = 0; i < Math.ceil(VMS / 40); i++) {
    const org = await makeOrg(pg), release = `dpl_${ulid()}`;
    orgs.push(org); app = `app_${ulid()}`;
    await pg`INSERT INTO apps (id, org_id, slug, source, port) VALUES (${app}, ${org}, ${app.slice(-20).toLowerCase()}, ${image}, 80)`;
    await pg`INSERT INTO app_deployments (id, app_id, org_id, seq, source, status) VALUES (${release}, ${app}, ${org}, 1, ${image}, 'live')`;
    await Promise.all(Array.from({ length: Math.min(40, VMS - tokens.length) }, async () => {
      const vm = `avm_${ulid()}`; tokens.push(traceToken(vm));
      await pg`INSERT INTO app_vms (id, app_id, deployment_id, sandbox_id, state) VALUES (${vm}, ${app}, ${release}, ${await makeSandbox(pg, { orgId: org, templateId: template })}, 'serving')`;
    }));
  }
  await setConfig(K.APPS_ENABLED, true, 'otlp-bench');
  await setConfig(K.ORG_OVERRIDES, Object.fromEntries(orgs.map((o) => [o, { apps: 20 }])), 'otlp-bench');
  const { Hono } = await import('hono'), { appsRoute } = await import('./apps'), { otlpRoute } = await import('./otlp');
  const api = new Hono<{ Variables: { auth: any } }>();
  api.route('/', otlpRoute);
  api.use('*', async (c, next) => { c.set('auth', { orgId: orgs.at(-1), role: 'org', apiKeyId: null, userId: undefined }); await next(); });
  api.route('/v1/apps', appsRoute);
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (r) => api.fetch(r) });
  const ask = async (ms: number[]) => { const t = performance.now(), r = await api.request(`/v1/apps/${app}`); await r.text(); if (r.status !== 200) throw new Error(`the app: ${r.status}`); ms.push(performance.now() - t); };
  for (let i = 0; i < 20; i++) await ask([]);
  for (const name of ['nothing', `${VMS} VMs begin within 2 s`]) {
    const ms: number[] = [], all: Promise<void>[] = [];
    let on = true;
    const sender = name === 'nothing' ? null : Bun.spawn(['bun', import.meta.path, 'send', String(server.port)], { stdin: new Blob([tokens.join(',')]), stdout: 'pipe', stderr: 'inherit' });
    // 25 a second whatever became of the last one: a queue is seen, and not waited out.
    const asking = (async () => { while (on) { all.push(ask(ms)); await Bun.sleep(40); } })();
    const said = sender ? JSON.parse(await new Response(sender.stdout).text()) : (await Bun.sleep(4_000), {});
    on = false; await asking; await Promise.all(all);
    console.log(JSON.stringify({ beside: name, requests: ms.length, p50_ms: quantile(ms, 0.5), p99_ms: quantile(ms, 0.99), max_ms: quantile(ms, 1), ...said }));
  }
  await server.stop(true);
} finally {
  await resetConfig(K.APPS_ENABLED, 'otlp-bench'); await resetConfig(K.ORG_OVERRIDES, 'otlp-bench');
  for (const org of orgs) { await pg`DELETE FROM apps WHERE org_id = ${org}`; await pg`DELETE FROM sandboxes WHERE org_id = ${org}`; await cleanupOrg(pg, org); }
  await pg`DELETE FROM templates WHERE id = ${template}`;
  await store.stop(); await pg.end(); between.stop(true);
}
process.exit(0);
