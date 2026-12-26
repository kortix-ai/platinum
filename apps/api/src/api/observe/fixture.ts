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
    api.use('*', async (c, next) => { c.set('auth', { orgId: this.as, role: 'org', apiKeyId: null, userId: undefined }); await next(); });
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
  /** GET as an organization, its request budget as full as after a quiet while. */
  async get(path: string, params: Record<string, string | number> = {}, org = this.orgs[0]!): Promise<Answer> {
    (await import('../../rateLimit')).__resetBucketsForTest();
    this.as = org;
    const r = await this.api.request(`/${path}?${new URLSearchParams(Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])))}`);
    return { status: r.status, body: await r.json().catch(() => null), headers: r.headers };
  }
}
