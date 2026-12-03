// Every browser kind's global template builds itself, against a REAL Postgres.
//
// Production once had the headless template and had never built the headful one: switching
// Browsers on built only headless (admin.ts called buildTemplate(auth), whose kind defaults to
// headless), nothing else built templates, and a headful create told the operator to build it
// with POST /v1/browsers/template. Here: the region leader's keeper builds each kind's
// current template when it is missing, or when its last build failed past the retry window, and
// only then; switching Browsers on builds every kind; and a create that finds nothing is told,
// admin or not, that browsers are being set up, while it starts the build.
//
// The templates route is faked at its one entry point (it lands a `building` row, as the real
// one does), and the kinds' template names are unique to this run, so no other file's
// templates are seen or touched. Installs module mocks: run in its own process.
//
// Run: `bun test src/browsers/templates.int.test.ts`
import { afterAll, afterEach, beforeAll, describe, expect, mock } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';

const pg = intPg(2);
const run = `${process.pid.toString(36)}${Date.now().toString(36)}`;

const realImage = await import('./image');
const NAMES = { headless: `zztest-browser-${run}`, headful: `zztest-headful-${run}` } as const;
mock.module('./image', () => ({
  ...realImage,
  BROWSER_KINDS: {
    headless: { ...realImage.BROWSER_KINDS.headless, template: NAMES.headless, prefixes: [NAMES.headless],
      build: { ...realImage.BROWSER_KINDS.headless.build, name: NAMES.headless } },
    headful: { ...realImage.BROWSER_KINDS.headful, template: NAMES.headful, prefixes: [NAMES.headful],
      build: { ...realImage.BROWSER_KINDS.headful.build, name: NAMES.headful } },
  },
}));

// The builds the browsers module started, in order, each with the authority it built as.
const builds: { name: string; id: string; auth: any }[] = [];
const realTemplates = await import('../api/templates');
mock.module('../api/templates', () => ({
  ...realTemplates,
  templatesRoute: new Hono<any>().post('/from-image', async (c) => {
    const body = await c.req.json();
    const id = `tpl_zztest_${run}_build_${Math.random().toString(36).slice(2, 10)}`;
    await pg`INSERT INTO templates (id, name, version, kernel_path, rootfs_path, default_cpu, default_ram_mb, default_disk_gb, state, created_at)
             VALUES (${id}, ${body.name}, 'v1', '/x/vmlinux', '/x/rootfs.ext4', 1, 512, 2, 'building', now())`;
    builds.push({ name: body.name, id, auth: c.get('auth') });
    return c.json({ id, state: 'building' }, 202);
  }),
}));

const { BrowserError, FAILED_BUILD_RETRY_MS, buildBrowserTemplates, createBrowser, ensureBrowserTemplates } = await import('./service');
const { K, __setConfigValueForTest, cfgBool, setConfig, loadConfig } = await import('../config');

const leader = () => true;
const follower = () => false;
const builtNames = () => builds.map((b) => b.name).sort();
const rowsOf = async (name: string) =>
  (await pg`SELECT id, state FROM templates WHERE org_id IS NULL AND name = ${name} ORDER BY created_at`) as unknown as { id: string; state: string }[];
const seed = async (name: string, state: string, ageMs = 0) => {
  const id = `tpl_zztest_${run}_seed_${Math.random().toString(36).slice(2, 10)}`;
  await pg`INSERT INTO templates (id, name, version, kernel_path, rootfs_path, default_cpu, default_ram_mb, default_disk_gb, state, created_at)
           VALUES (${id}, ${name}, 'v1', '/x/vmlinux', '/x/rootfs.ext4', 1, 512, 2, ${state}, now() - ${`${Math.ceil(ageMs / 1000)} seconds`}::interval)`;
  return id;
};
/** Until the background builds land, or the deadline: a fire-and-forget start gives no promise. */
async function waitBuilds(n: number, ms = 5_000) {
  for (const end = Date.now() + ms; builds.length < n && Date.now() < end;) await Bun.sleep(25);
}

// The stored flag, put back after the test that switches it through the admin route.
let flagBefore = false;
beforeAll(async () => {
  if (!DB_READY) return;
  await loadConfig();
  flagBefore = cfgBool(K.BROWSERS_ENABLED);
});
afterEach(async () => {
  __setConfigValueForTest(K.BROWSERS_ENABLED, undefined);
  builds.length = 0;
  if (DB_READY) await pg`DELETE FROM templates WHERE org_id IS NULL AND name IN (${NAMES.headless}, ${NAMES.headful})`;
});
afterAll(async () => {
  if (DB_READY) await pg`DELETE FROM templates WHERE id LIKE ${`tpl_zztest_${run}%`}`;
  await pg.end();
});

describe('the region leader builds every kind\'s current template', () => {
  dbTest('none built: one build per kind, as the operator, however many passes ask at once; the next pass starts nothing', async () => {
    __setConfigValueForTest(K.BROWSERS_ENABLED, true);
    expect(await Promise.all([ensureBrowserTemplates(leader), ensureBrowserTemplates(leader)])).toEqual([true, true]);
    expect(builtNames()).toEqual([NAMES.headful, NAMES.headless].sort());
    for (const b of builds) expect(b.auth).toMatchObject({ role: 'admin', apiKeyId: null, orgId: expect.any(String) });
    expect(await ensureBrowserTemplates(leader)).toBe(true);
    expect(builds).toHaveLength(2);
    for (const name of Object.values(NAMES)) expect((await rowsOf(name)).map((r) => r.state)).toEqual(['building']);
  });

  dbTest('both ready: nothing is built', async () => {
    __setConfigValueForTest(K.BROWSERS_ENABLED, true);
    await seed(NAMES.headless, 'ready');
    await seed(NAMES.headful, 'ready');
    expect(await ensureBrowserTemplates(leader)).toBe(true);
    expect(builds).toEqual([]);
  });

  dbTest('one ready, one never built: only the missing kind is built', async () => {
    __setConfigValueForTest(K.BROWSERS_ENABLED, true);
    await seed(NAMES.headless, 'ready');
    await ensureBrowserTemplates(leader);
    expect(builtNames()).toEqual([NAMES.headful]);
  });

  dbTest('a build that failed inside the retry window is left alone', async () => {
    __setConfigValueForTest(K.BROWSERS_ENABLED, true);
    await seed(NAMES.headless, 'ready');
    await seed(NAMES.headful, 'failed', FAILED_BUILD_RETRY_MS - 60_000);
    await ensureBrowserTemplates(leader);
    expect(builds).toEqual([]);
  });

  dbTest('a build that failed past the retry window is built again, once', async () => {
    __setConfigValueForTest(K.BROWSERS_ENABLED, true);
    await seed(NAMES.headless, 'ready');
    await seed(NAMES.headful, 'failed', FAILED_BUILD_RETRY_MS + 60_000);
    await ensureBrowserTemplates(leader);
    await ensureBrowserTemplates(leader);
    expect(builtNames()).toEqual([NAMES.headful]);
    expect((await rowsOf(NAMES.headful)).map((r) => r.state)).toEqual(['failed', 'building']);
  });

  dbTest('Browsers off: nothing is read or built', async () => {
    __setConfigValueForTest(K.BROWSERS_ENABLED, false);
    expect(await ensureBrowserTemplates(leader)).toBe(false);
    expect(builds).toEqual([]);
    expect(await rowsOf(NAMES.headless)).toEqual([]);
  });

  dbTest('a follower builds nothing, Browsers on or not', async () => {
    __setConfigValueForTest(K.BROWSERS_ENABLED, true);
    expect(await ensureBrowserTemplates(follower)).toBe(false);
    expect(builds).toEqual([]);
    expect(await rowsOf(NAMES.headful)).toEqual([]);
  });
});

describe('a create that finds no template of its kind', () => {
  const member = { orgId: 'org_zztest_member', apiKeyId: 'key_zztest', role: 'member' } as any;
  const admin = { orgId: 'org_zztest_admin', apiKeyId: null, role: 'admin' } as any;

  dbTest('is told plainly to retry in a minute, admin or not, never to build anything, and starts the build once', async () => {
    for (const [headful, label] of [[true, 'Headful browsers'], [false, 'Browsers']] as const) {
      for (const auth of [member, admin]) {
        const err = await createBrowser(auth, { headful }, null).then(() => null, (e) => e);
        expect(err).toBeInstanceOf(BrowserError);
        expect(err).toMatchObject({ status: 503, code: 'browser_template_unavailable', retryAfterS: 60 });
        expect(err.message).toBe(`${label} are being set up for this release (a few minutes). Try again in a minute.`);
        expect(err.message).not.toMatch(/POST|\/v1\/browsers\/template|administrator|build it/i);
      }
    }
    await waitBuilds(2);
    await Bun.sleep(100);
    expect(builtNames()).toEqual([NAMES.headful, NAMES.headless].sort());
  });

  dbTest('while that build runs, the same answer, and no second build', async () => {
    await seed(NAMES.headful, 'building');
    const err = await createBrowser(member, { headful: true }, null).then(() => null, (e) => e);
    expect(err).toMatchObject({ status: 503, code: 'browser_template_unavailable', retryAfterS: 60,
      message: 'Headful browsers are being set up for this release (a few minutes). Try again in a minute.' });
    await Bun.sleep(200);
    expect(builds).toEqual([]);
  });
});

describe('switching Browsers on', () => {
  const adminRouteApp = async () => {
    const { adminRoute } = await import('../api/admin');
    const app = new Hono<any>();
    app.use('*', async (c, next) => { c.set('auth', { role: 'admin', userId: 'usr_zztest_admin' }); await next(); });
    app.route('/internal/admin', adminRoute);
    return app;
  };
  const putFlag = (app: Hono<any>, value: boolean) => app.request(`/internal/admin/config/${K.BROWSERS_ENABLED}`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value }),
  });

  dbTest('builds every kind, headful included; switching them off builds nothing', async () => {
    const app = await adminRouteApp();
    try {
      expect((await putFlag(app, false)).status).toBe(200);
      await Bun.sleep(200);
      expect(builds).toEqual([]);

      expect((await putFlag(app, true)).status).toBe(200);
      await waitBuilds(2);
      expect(builtNames()).toEqual([NAMES.headful, NAMES.headless].sort());
      // Built as the operator org: the internal admin credential carries no org of its own.
      for (const b of builds) expect(b.auth).toMatchObject({ role: 'admin', orgId: expect.any(String) });
      // Already building: switching on again builds nothing more.
      expect((await putFlag(app, true)).status).toBe(200);
      await Bun.sleep(200);
      expect(builds).toHaveLength(2);
    } finally {
      await setConfig(K.BROWSERS_ENABLED, flagBefore, 'browsers/templates.int.test');
      await loadConfig();
    }
  }, 20_000);

  dbTest('buildBrowserTemplates is the same build: nothing new while one runs or is ready', async () => {
    await seed(NAMES.headless, 'ready');
    await seed(NAMES.headful, 'building');
    await buildBrowserTemplates();
    expect(builds).toEqual([]);
  });
});
