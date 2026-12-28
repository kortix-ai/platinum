#!/usr/bin/env bun
// The OTHER control-plane process of cp-burst.ts (CPB_PEER=1): the one the hosts report to. It serves the hosts'
// completions (POST /internal/hosts/:id/commands/complete) on its own request pool, and takes part in the region's
// LISTEN/NOTIFY wakes (dbWake.ts) as a control plane does, so the creates waiting in cp-burst.ts's process are woken
// across processes, as on us-east where creates served by one node are reported to the other.
//
// Env: DATABASE_URL (the delayed Postgres), CPB_PEER_PORT. POST /reload re-reads app_config (each arm's settings).
// Prints "READY <port>" on stdout once it listens.
process.env.PT_DB_POOL_MAX ??= '16';
process.env.PT_REGION ??= 'eu-west';
process.env.PT_DB_POOL_MONITOR ??= '0';
const quiet = (...a: unknown[]) => { if (process.env.CPB_VERBOSE === '1') console.error('[peer]', ...a); };
console.log = quiet; console.info = quiet;
const { Hono } = await import('hono');
const { loadConfig, cfgBool, K, completeCrossProcessEnabled } = await import('../src/config');
await loadConfig();
const { hostsRoute } = await import('../src/api/hosts');
const { installBootHintDbWake, installSandboxEventsDbWake, startDbWake, dbWakeSnapshot } = await import('../src/dbWake');
installSandboxEventsDbWake(() => cfgBool(K.SANDBOX_EVENTS_DB_WAKE));
installBootHintDbWake((orgId) => cfgBool(K.SANDBOX_EVENTS_DB_WAKE) && completeCrossProcessEnabled(orgId));
startDbWake();
const app = new Hono<any>();
// Every request inside requestScope, as server.ts serves them (db/backgroundStatements.ts scopeServe).
const { requestScope } = await import('../src/db/backgroundStatements');
app.use('*', (_c: any, next: any) => requestScope.run(true, () => next()));
app.post('/reload', async (c) => { await loadConfig(); return c.json({ ok: true }); });
app.get('/db-wake', (c) => c.json(dbWakeSnapshot()));
app.use('/internal/hosts/*', async (c: any, next: any) => {
  c.set('auth', { orgId: 'org_admin', apiKeyId: 'key_cpb_host', role: 'host', hostId: c.req.path.split('/')[3], scopes: ['host:*'] });
  await next();
});
app.route('/internal/hosts', hostsRoute);
app.onError((e: any, c: any) => c.json({ error: String(e?.message ?? e) }, 500));
const server = Bun.serve({ port: Number(process.env.CPB_PEER_PORT ?? 0), hostname: '127.0.0.1', fetch: app.fetch });
process.stdout.write(`READY ${server.port}\n`);
