// What the tests of these routes share: the real /v1/apps routes over a real
// Postgres and a real store, for two organizations, with apps that are rows only.
import { ulid } from 'ulid';
import { makeOrg, cleanupOrg } from '../../test/factories';
import type { intPg } from '../../test/integration';
import { testStore, type TestStore } from '../../telemetry/testStore';

process.env.PT_SECRETS_KEY ||= '0'.repeat(64);
process.env.EDGE_HINT_SECRET ||= 'observe-hint-secret';
type Answer = { status: number; body: any; headers: Headers };

export class Observed {
  orgs: string[] = [];
  store!: TestStore;
  private api!: { request: (url: string) => Response | Promise<Response> };
  private as = '';
  /** What the key that asks may do; without: a person, who may do all. */
  scopes?: string[];
  constructor(readonly pg: ReturnType<typeof intPg>) {}

  async up(): Promise<void> {
    this.store = await testStore();
    this.orgs = [await makeOrg(this.pg), await makeOrg(this.pg)];
    const { Hono } = await import('hono');
    const { appsRoute } = await import('../apps');
    const { apiOnError } = await import('../../apiOnError');
    const { K, setConfig } = await import('../../config');
    await setConfig(K.APPS_ENABLED, true, 'observe-test');
    await setConfig(K.ORG_OVERRIDES, Object.fromEntries(this.orgs.map((o) => [o, { apps: 20 }])), 'observe-test');
    const api = new Hono<{ Variables: { auth: any } }>();
    api.use('*', async (c, next) => { c.set('auth', { orgId: this.as, role: 'org', apiKeyId: null, userId: undefined, scopes: this.scopes }); await next(); });
    api.route('/', appsRoute);
    api.onError(apiOnError);
    this.api = api;
  }
  async down(): Promise<void> {
    const { K, resetConfig } = await import('../../config');
    await resetConfig(K.APPS_ENABLED, 'observe-test').catch(() => {});
    await resetConfig(K.ORG_OVERRIDES, 'observe-test').catch(() => {});
    for (const org of this.orgs) {
      await this.pg`DELETE FROM app_deployments WHERE org_id = ${org}`;
      await this.pg`DELETE FROM apps WHERE org_id = ${org}`;
      await cleanupOrg(this.pg, org);
    }
    await this.store?.stop();
  }
  /** An app that is a row, and nothing in the store. */
  async app(org = this.orgs[0]!, env: Record<string, unknown> = {}): Promise<string> {
    const id = `app_${ulid()}`;
    await this.pg`INSERT INTO apps (id, org_id, slug, source, port, runtime_env) VALUES (${id}, ${org}, ${id.slice(-20).toLowerCase()}, ${this.pg.json({ kind: 'image', image: 'web:1' })}, 80, ${this.pg.json(env as any)})`;
    return id;
  }
  /** While `run` runs, every question these routes ask the store passes `on` first: it can wait, or answer itself. */
  async through(on: (params: URLSearchParams, n: number) => unknown, run: () => Promise<void>): Promise<void> {
    const was = process.env.PT_TELEMETRY_READ_URL!, to = new URL(was);
    let n = 0;
    const between = Bun.serve({ port: 0, hostname: '127.0.0.1', idleTimeout: 60, fetch: async (req) => {
      const { search, searchParams } = new URL(req.url), body = await req.text();
      // The store's self-test names no app.
      const own = searchParams.has('param_app') ? await on(searchParams, n++) : undefined;
      if (own instanceof Response) return own;
      const headers = new Headers(req.headers); headers.delete('host'); headers.set('accept-encoding', 'identity');
      return fetch(`${to.origin}/${search}`, { method: 'POST', headers, body });
    } });
    const through = new URL(was); through.port = String(between.port);
    process.env.PT_TELEMETRY_READ_URL = through.href;
    try { await run(); } finally { process.env.PT_TELEMETRY_READ_URL = was; await between.stop(true); }
  }
  /** What the store says of a question that answers too much, or reads too much. */
  static tooBroad = (what: 'answers' | 'reads'): Response => new Response('', { status: 500, headers: { 'x-clickhouse-exception-code': what === 'answers' ? '396' : '241' } });
  /** GET as an organization, its request budget as full as after a quiet while. */
  async get(path: string, params: Record<string, string | number> = {}, org = this.orgs[0]!): Promise<Answer> {
    (await import('../../rateLimit')).__resetBucketsForTest();
    this.as = org;
    const r = await this.api.request(`/${path}?${new URLSearchParams(Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])))}`);
    return { status: r.status, body: await r.json().catch(() => null), headers: r.headers };
  }
}
