// What a flood of trace batches does to the control plane's thread, which serves every visitor: how long it is held, and
// how long the smallest request beside them takes. The telemetry process and the senders are processes of their own.
// Run: PT_INT_TELEMETRY_URL=… DATABASE_URL=… NODE_ENV=test bun src/api/otlp.bench.ts [seconds a part]
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import postgres from 'postgres';
import { ulid } from 'ulid';

const SECONDS = Number(process.argv[2] ?? 10);
const quantile = (all: number[], q: number) => Math.round(10 * ([...all].sort((a, b) => a - b)[Math.min(all.length - 1, Math.floor(all.length * q))] ?? 0)) / 10;

if (process.argv[2] === 'send') {
  // The senders: `rate` batches a second over all tokens, each `spans` spans; and how the answers came.
  const [, , , port, rate, spans, seconds, kind] = process.argv, tokens = process.env.TOKENS!.split(',');
  const hex = (n: number) => Buffer.from(crypto.getRandomValues(new Uint8Array(n / 2))).toString('hex');
  const batch = () => {
    const at = Date.now(), traceId = hex(32);
    return gzipSync(JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: Array.from({ length: Number(spans) }, (_, i) => ({ traceId, spanId: hex(16), name: i ? 'SELECT orders' : 'GET /orders/:id', kind: i ? 3 : 2, startTimeUnixNano: `${at - 20}000000`, endTimeUnixNano: `${at}000000`,
      attributes: [['http.route', '/orders/:id'], ['url.full', `https://shop.example/orders/${i}?q=${hex(16)}`], ['db.query.text', `SELECT * FROM orders WHERE id = ${i} AND customer = '${hex(16)}'`], ['server.address', '10.0.0.4']].map(([key, stringValue]) => ({ key, value: { stringValue } })) })) }] }] }));
  };
  const bodies = Array.from({ length: 50 }, () => (kind === 'bombs' ? gzipSync(Buffer.alloc(32 * 1024 * 1024)) : batch()));
  const codes: Record<string, number> = {}, ms: number[] = [], all: Promise<unknown>[] = [];
  let kept = 0;
  for (let i = 0, t0 = performance.now(); performance.now() - t0 < Number(seconds) * 1000; i++) {
    const t = performance.now();
    all.push(fetch(`http://127.0.0.1:${port}/v1/otlp/v1/traces`, { method: 'POST', body: bodies[i % bodies.length], headers: { 'content-type': 'application/json', 'content-encoding': 'gzip', 'x-platinum-trace-token': tokens[i % tokens.length]! } })
      .then(async (r) => { await r.text(); codes[r.status] = (codes[r.status] ?? 0) + 1; if (r.ok) { ms.push(performance.now() - t); kept++; } }, () => { codes.failed = (codes.failed ?? 0) + 1; }));
    await Bun.sleep(t0 + (i + 1) * 1000 / Number(rate) - performance.now());
  }
  await Promise.all(all);
  console.log(JSON.stringify({ codes, batches_kept_s: Math.round(kept / Number(seconds)), sent_kib: Math.round(bodies[0]!.length / 1024), answer_p50_ms: quantile(ms, 0.5), answer_p99_ms: quantile(ms, 0.99) }));
  process.exit(0);
}

process.env.PT_SECRETS_KEY ||= '0'.repeat(64); process.env.EDGE_HINT_SECRET ||= 'otlp-bench-secret';
const { testStore } = await import('../telemetry/testStore');
const { makeOrg, makeSandbox, makeTemplate, cleanupOrg } = await import('../test/factories');
const { K, setConfig, resetConfig } = await import('../config');
const { traceToken } = await import('../apps/traceToken');
const pg = postgres(process.env.DATABASE_URL!, { max: 2 }) as any, dir = mkdtempSync(join(tmpdir(), 'otlp-bench-')), store = await testStore(), template = await makeTemplate(pg), orgs: string[] = [], tokens: string[] = [];
process.env.PT_TELEMETRY_SOCKET = join(dir, 'socket');
const child = Bun.spawn(['bun', join(import.meta.dir, '../../scripts/telemetry.ts')], { env: { ...process.env, PT_TELEMETRY_DIR: join(dir, 'telemetry') }, stdout: 'ignore', stderr: 'inherit' });
try {
  for (let i = 0; i < 16; i++) {
    const org = await makeOrg(pg), app = `app_${ulid()}`, release = `dpl_${ulid()}`;
    orgs.push(org);
    await pg`INSERT INTO apps (id, org_id, slug, source, port) VALUES (${app}, ${org}, ${app.slice(-20).toLowerCase()}, ${pg.json({ kind: 'image', image: 'web:1' })}, 80)`;
    await pg`INSERT INTO app_deployments (id, app_id, org_id, seq, source, status) VALUES (${release}, ${app}, ${org}, 1, ${pg.json({ kind: 'image', image: 'web:1' })}, 'live')`;
    for (let v = 0; v < 4; v++) {
      const vm = `avm_${ulid()}`;
      await pg`INSERT INTO app_vms (id, app_id, deployment_id, sandbox_id, state) VALUES (${vm}, ${app}, ${release}, ${await makeSandbox(pg, { orgId: org, templateId: template })}, 'serving')`;
      tokens.push(traceToken(vm));
    }
  }
  await setConfig(K.APPS_ENABLED, true, 'otlp-bench');
  await setConfig(K.ORG_OVERRIDES, Object.fromEntries(orgs.map((o) => [o, { apps: 20 }])), 'otlp-bench');
  const { otlpRoute } = await import('./otlp');
  const { handOver } = await import('../telemetry/client');
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (r) => (new URL(r.url).pathname === '/ping' ? new Response('ok') : otlpRoute.fetch(r)) });
  for (let i = 0; i < 200 && !(await handOver('nothing', new Uint8Array()))?.status; i++) await Bun.sleep(50);
  await Bun.sleep(1_000);
  for (const [name, rate, spans, kind] of [['nothing', 0, 0, ''], ['20 batches a second of 100 spans', 20, 100, ''], ['a flood: 400 a second of 500 spans', 400, 500, ''], ['a flood of bombs: 400 a second of 32 MiB', 400, 0, 'bombs']] as const) {
    const held: number[] = [], pings: number[] = [];
    let on = true, last = performance.now();
    // How late the thread comes back to a timer of 1 ms.
    const tick = setInterval(() => { const now = performance.now(); held.push(now - last - 1); last = now; }, 1);
    const pinging = (async () => { while (on) { const t = performance.now(); await (await fetch(`http://127.0.0.1:${server.port}/ping`)).text(); pings.push(performance.now() - t); await Bun.sleep(10); } })();
    const cpu = process.cpuUsage(), t0 = performance.now();
    const sender = rate ? Bun.spawn(['bun', import.meta.path, 'send', String(server.port), String(rate), String(spans), String(SECONDS), kind], { env: { ...process.env, TOKENS: tokens.join(',') }, stdout: 'pipe' }) : null;
    const said = sender ? JSON.parse(await new Response(sender.stdout).text()) : (await Bun.sleep(SECONDS * 1000), {});
    const used = process.cpuUsage(cpu);
    on = false; clearInterval(tick); await pinging;
    console.log(JSON.stringify({ name, cpu_pct: Math.round((used.user + used.system) / 10 / (performance.now() - t0)), held_p99_ms: quantile(held, 0.99), held_max_ms: quantile(held, 1), holds: held.length, pings: pings.length, ping_p50_ms: quantile(pings, 0.5), ping_p99_ms: quantile(pings, 0.99), ...said }));
  }
  await server.stop(true);
  await Bun.sleep(2_000);
  console.log(JSON.stringify((await store.rows("SELECT sum(rows) AS spans_stored FROM system.parts WHERE active AND database = currentDatabase() AND table = 'app_spans' AND partition != '2100-01-01'"))[0]));
} finally {
  child.kill('SIGTERM'); await child.exited;
  await resetConfig(K.APPS_ENABLED, 'otlp-bench'); await resetConfig(K.ORG_OVERRIDES, 'otlp-bench');
  for (const org of orgs) { await pg`DELETE FROM apps WHERE org_id = ${org}`; await pg`DELETE FROM sandboxes WHERE org_id = ${org}`; await cleanupOrg(pg, org); }
  await pg`DELETE FROM templates WHERE id = ${template}`;
  await store.stop(); await pg.end(); rmSync(dir, { recursive: true, force: true });
}
process.exit(0);
