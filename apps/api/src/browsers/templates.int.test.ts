// Every browser kind's global template builds itself, against a REAL Postgres.
//
// Production once had the headless template and had never built the headful one: switching
// Browsers on built only headless (admin.ts called buildTemplate(auth), whose kind defaults to
// headless), nothing else built templates, and a headful create told the operator to build it
// with POST /v1/browsers/template. Here:
//   - the home region leader's keeper builds each kind's current template when it is missing,
//     and only then; no other region ever starts a build (the catalogue is global, and a build
//     stamps its host's region on the row, which every create naming no region inherits);
//   - failed attempts back off, doubling from FAILED_BUILD_RETRY_MS to FAILED_BUILD_MAX_RETRY_MS,
//     a refusal that left no row counted too, with one warning per attempt and none per wait;
//   - switching Browsers on builds every kind, as the admin who did;
//   - a create that finds nothing is told, admin or not, that browsers are being set up, or,
//     after a failed build, that they are unavailable and retried (an admin also reads why).
//
// The templates route is faked at its one entry point (it lands a `building` row, as the real
// one does, or refuses without one), the kinds' template names are unique to this run, so no
// other file's templates are seen or touched, and whether this is the home region is a switch.
// Installs module mocks: run in its own process.
//
// Run: `bun test src/browsers/templates.int.test.ts`
import { afterAll, afterEach, beforeAll, describe, expect, mock, setSystemTime, spyOn, test } from 'bun:test';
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

// Whether this control plane serves the home region (cpRegion.ts isHomeRegion).
let home = true;
const realCpRegion = await import('../cpRegion');
mock.module('../cpRegion', () => ({ ...realCpRegion, isHomeRegion: () => home }));

// The builds the templates route took, in order, each with the authority it built as; every
// request it got, refused or not; and, when set, the status it refuses with (no row, as the
// real route's "no healthy host available for build").
const builds: { name: string; id: string; auth: any }[] = [];
const requests: string[] = [];
let refuse: number | null = null;
const realTemplates = await import('../api/templates');
mock.module('../api/templates', () => ({
  ...realTemplates,
  // The headless template builds from a spec, the headful one from its image (image.ts BROWSER_KINDS).
  templatesRoute: ['/from-spec', '/from-image'].reduce((app, route) => app.post(route, async (c: any) => {
    const body = await c.req.json();
    requests.push(body.name);
    if (refuse) return c.json({ error: 'no healthy host available for build', code: 'unavailable' }, refuse as 503);
    const id = `tpl_zztest_${run}_build_${Math.random().toString(36).slice(2, 10)}`;
    await pg`INSERT INTO templates (id, name, version, kernel_path, rootfs_path, default_cpu, default_ram_mb, default_disk_gb, state, created_at)
             VALUES (${id}, ${body.name}, 'v1', '/x/vmlinux', '/x/rootfs.ext4', 1, 512, 2, 'building', now())`;
    builds.push({ name: body.name, id, auth: c.get('auth') });
    return c.json({ id, state: 'building' }, 202);
  }), new Hono<any>()),
}));

const {
  BrowserError, FAILED_BUILD_MAX_RETRY_MS, FAILED_BUILD_RETRY_MS, buildBrowserTemplates, buildRetryMs, buildTemplate,
  createBrowser, ensureBrowserTemplates,
} = await import('./service');
const { K, __setConfigValueForTest, cfgBool, setConfig, loadConfig } = await import('../config');

const MIN = 60_000;
const leader = () => true;
const follower = () => false;
const member = { orgId: 'org_zztest_member', apiKeyId: 'key_zztest', role: 'member' } as any;
const admin = { orgId: 'org_zztest_admin', apiKeyId: null, role: 'admin' } as any;
const builtNames = () => builds.map((b) => b.name).sort();
const rowsOf = async (name: string) =>
  (await pg`SELECT id, state FROM templates WHERE org_id IS NULL AND name = ${name} ORDER BY created_at`) as unknown as { id: string; state: string }[];
const seed = async (name: string, state: string, ageMs = 0, buildLogs: string | null = null) => {
  const id = `tpl_zztest_${run}_seed_${Math.random().toString(36).slice(2, 10)}`;
  await pg`INSERT INTO templates (id, name, version, kernel_path, rootfs_path, default_cpu, default_ram_mb, default_disk_gb, state, build_logs, created_at)
           VALUES (${id}, ${name}, 'v1', '/x/vmlinux', '/x/rootfs.ext4', 1, 512, 2, ${state}, ${buildLogs},
                   now() - ${`${Math.ceil(ageMs / 1000)} seconds`}::interval)`;
  return id;
};
/** Until the background builds land, or the deadline: a fire-and-forget start gives no promise. */
async function waitBuilds(n: number, ms = 5_000) {
  for (const end = Date.now() + ms; builds.length < n && Date.now() < end;) await Bun.sleep(25);
}
/** The create's refusal: a create that gets this far never makes anything in these tests. */
const refusal = (auth: any, headful: boolean) => createBrowser(auth, { headful }, null).then(() => null, (e) => e);
const SETTING_UP = (what: string) => `${what} are being set up for this release (a few minutes). Try again in a minute.`;
const FAILED = (what: string) => `${what} are temporarily unavailable: the image build failed; retrying automatically.`;

// The stored flag, put back after the test that switches it through the admin route.
let flagBefore = false;
beforeAll(async () => {
  if (!DB_READY) return;
  await loadConfig();
  flagBefore = cfgBool(K.BROWSERS_ENABLED);
});
afterEach(async () => {
  __setConfigValueForTest(K.BROWSERS_ENABLED, undefined);
  setSystemTime();
  home = true;
  refuse = null;
  builds.length = 0;
  requests.length = 0;
  if (DB_READY) await pg`DELETE FROM templates WHERE org_id IS NULL AND name IN (${NAMES.headless}, ${NAMES.headful})`;
});
afterAll(async () => {
  if (DB_READY) await pg`DELETE FROM templates WHERE id LIKE ${`tpl_zztest_${run}%`}`;
  await pg.end();
});

describe('the home region leader builds every kind\'s current template', () => {
  dbTest('none built: one build per kind, as the operator, however many passes ask at once; the next pass starts nothing', async () => {
    __setConfigValueForTest(K.BROWSERS_ENABLED, true);
    expect(await Promise.all([ensureBrowserTemplates(leader), ensureBrowserTemplates(leader)])).toEqual([true, true]);
    expect(builtNames()).toEqual([NAMES.headful, NAMES.headless].sort());
    for (const b of builds) {
      expect(b.auth).toMatchObject({ role: 'admin', apiKeyId: null, orgId: expect.any(String) });
      expect(b.auth.userId).toBeUndefined();
    }
    expect(await ensureBrowserTemplates(leader)).toBe(true);
    expect(builds).toHaveLength(2);
    for (const name of Object.values(NAMES)) expect((await rowsOf(name)).map((r) => r.state)).toEqual(['building']);
  });

  dbTest('both ready: nothing is built', async () => {
    __setConfigValueForTest(K.BROWSERS_ENABLED, true);
    await seed(NAMES.headless, 'ready');
    await seed(NAMES.headful, 'ready');
    expect(await ensureBrowserTemplates(leader)).toBe(true);
    expect(requests).toEqual([]);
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
    await seed(NAMES.headful, 'failed', FAILED_BUILD_RETRY_MS - MIN);
    await ensureBrowserTemplates(leader);
    expect(requests).toEqual([]);
  });

  dbTest('a build that failed past the retry window is built again, once', async () => {
    __setConfigValueForTest(K.BROWSERS_ENABLED, true);
    await seed(NAMES.headless, 'ready');
    await seed(NAMES.headful, 'failed', FAILED_BUILD_RETRY_MS + MIN);
    await ensureBrowserTemplates(leader);
    await ensureBrowserTemplates(leader);
    expect(builtNames()).toEqual([NAMES.headful]);
    expect((await rowsOf(NAMES.headful)).map((r) => r.state)).toEqual(['failed', 'building']);
  });

  dbTest('Browsers off: nothing is read or built', async () => {
    __setConfigValueForTest(K.BROWSERS_ENABLED, false);
    expect(await ensureBrowserTemplates(leader)).toBe(false);
    expect(requests).toEqual([]);
  });

  dbTest('a follower builds nothing', async () => {
    __setConfigValueForTest(K.BROWSERS_ENABLED, true);
    expect(await ensureBrowserTemplates(follower)).toBe(false);
    expect(requests).toEqual([]);
  });
});

describe('a control plane outside the home region never starts a build', () => {
  dbTest('not its leader\'s keeper, not a create, not switching Browsers on, not the operator route', async () => {
    home = false;
    __setConfigValueForTest(K.BROWSERS_ENABLED, true);
    expect(await ensureBrowserTemplates(leader)).toBe(false);
    await buildBrowserTemplates(admin);
    // A create there waits for the home region's build like anyone else.
    for (const auth of [member, admin]) {
      expect(await refusal(auth, true)).toMatchObject({ status: 503, code: 'browser_template_unavailable', retryAfterS: 60, message: SETTING_UP('Headful browsers') });
    }
    const manual = await buildTemplate(admin, 'headful');
    expect(manual.status).toBe(409);
    expect(manual.body.code).toBe('not_home_region');
    await Bun.sleep(200);
    expect(requests).toEqual([]);
    expect(await rowsOf(NAMES.headful)).toEqual([]);
    // It still reads the replicated one the home region built.
    const id = await seed(NAMES.headful, 'ready');
    expect(await buildTemplate(admin, 'headful')).toEqual({ status: 200, body: { id, name: NAMES.headful, state: 'ready' } });
  });
});

describe('failed attempts back off', () => {
  test('the wait doubles from 10 minutes and stops at 6 hours', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 20].map(buildRetryMs)).toEqual([10, 20, 40, 80, 160, 320, 360, 360].map((m) => m * MIN));
    expect(FAILED_BUILD_RETRY_MS).toBe(10 * MIN);
    expect(FAILED_BUILD_MAX_RETRY_MS).toBe(6 * 60 * MIN);
  });

  dbTest('failed builds in a row are counted from the rows, on any control plane: three in a row wait 40 minutes after the last', async () => {
    __setConfigValueForTest(K.BROWSERS_ENABLED, true);
    await seed(NAMES.headless, 'ready');
    await seed(NAMES.headful, 'failed', 180 * MIN);
    await seed(NAMES.headful, 'failed', 100 * MIN);
    const last = await seed(NAMES.headful, 'failed', 15 * MIN);
    await ensureBrowserTemplates(leader);
    await pg`UPDATE templates SET created_at = now() - interval '39 minutes' WHERE id = ${last}`;
    await ensureBrowserTemplates(leader);
    expect(requests).toEqual([]);
    await pg`UPDATE templates SET created_at = now() - interval '41 minutes' WHERE id = ${last}`;
    await ensureBrowserTemplates(leader);
    expect(builtNames()).toEqual([NAMES.headful]);
  });

  dbTest('a refusal that left no row backs off too, one warning per attempt and none while it waits', async () => {
    __setConfigValueForTest(K.BROWSERS_ENABLED, true);
    await seed(NAMES.headless, 'ready');
    refuse = 503;
    const warn = spyOn(console, 'warn');
    const ours = () => warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes(NAMES.headful));
    try {
      const t0 = Date.now();
      await ensureBrowserTemplates(leader);
      expect(requests).toEqual([NAMES.headful]);
      expect(ours()).toHaveLength(1);
      expect(ours()[0]).toContain('build attempt 1 failed: the templates route refused it (503: no healthy host available for build); next attempt in 10 min');

      // Inside the 10 minutes: neither the keeper nor a create asks again, and nothing is logged.
      // The create reads that the build failed; an admin also reads why.
      await ensureBrowserTemplates(leader);
      expect(await refusal(member, true)).toMatchObject({ status: 503, code: 'browser_template_unavailable', retryAfterS: 60, message: FAILED('Headful browsers') });
      const forAdmin = await refusal(admin, true);
      expect(forAdmin.message).toBe(`${FAILED('Headful browsers')} Last failure: the templates route refused it (503: no healthy host available for build).`);
      await Bun.sleep(100);
      expect(requests).toHaveLength(1);
      expect(ours()).toHaveLength(1);

      setSystemTime(new Date(t0 + 11 * MIN));
      await ensureBrowserTemplates(leader);
      expect(requests).toHaveLength(2);
      expect(ours()[1]).toContain('build attempt 2 failed: the templates route refused it (503');
      expect(ours()[1]).toContain('next attempt in 20 min');

      // Two in a row: 20 minutes after the last.
      setSystemTime(new Date(t0 + 26 * MIN));
      await ensureBrowserTemplates(leader);
      expect(requests).toHaveLength(2);

      setSystemTime(new Date(t0 + 32 * MIN));
      refuse = null;
      await ensureBrowserTemplates(leader);
      expect(builtNames()).toEqual([NAMES.headful]);
      expect(ours()).toHaveLength(3);
      expect(ours()[2]).toContain('building it again, attempt 3 after 2 failed in a row (last: the templates route refused it (503');
      // Accepted: the count is gone, the building row answers from here on.
      expect(await refusal(member, true)).toMatchObject({ message: SETTING_UP('Headful browsers') });
    } finally {
      warn.mockRestore();
      // Past any wait, an accepted build clears this process's count, so a failure above does
      // not leak into the tests after it (a no-op when it passed).
      setSystemTime(new Date(Date.now() + 7 * 60 * MIN));
      refuse = null;
      await ensureBrowserTemplates(leader);
    }
  });
});

describe('a create that finds no template of its kind', () => {
  dbTest('is told plainly to retry in a minute, admin or not, never to build anything, and starts the build once', async () => {
    for (const [headful, label] of [[true, 'Headful browsers'], [false, 'Browsers']] as const) {
      for (const auth of [member, admin]) {
        const err = await refusal(auth, headful);
        expect(err).toBeInstanceOf(BrowserError);
        expect(err).toMatchObject({ status: 503, code: 'browser_template_unavailable', retryAfterS: 60, message: SETTING_UP(label) });
        expect(err.message).not.toMatch(/POST|\/v1\/browsers\/template|administrator|build it/i);
      }
    }
    await waitBuilds(2);
    await Bun.sleep(100);
    expect(builtNames()).toEqual([NAMES.headful, NAMES.headless].sort());
  });

  dbTest('while that build runs, the same answer, and no second build', async () => {
    await seed(NAMES.headful, 'building');
    expect(await refusal(member, true)).toMatchObject({ status: 503, code: 'browser_template_unavailable', retryAfterS: 60, message: SETTING_UP('Headful browsers') });
    await Bun.sleep(200);
    expect(requests).toEqual([]);
  });

  dbTest('after a failed build: unavailable and retried for everyone, the reason and the build log for an admin', async () => {
    const id = await seed(NAMES.headful, 'failed', 2 * MIN, 'STEP 3/7: RUN apt-get install -y chromium\nError: pulling image: manifest unknown\n');
    const forMember = await refusal(member, true);
    expect(forMember).toMatchObject({ status: 503, code: 'browser_template_unavailable', retryAfterS: 60, message: FAILED('Headful browsers') });
    expect((await refusal(admin, true)).message).toBe(`${FAILED('Headful browsers')} Last failure: Error: pulling image: manifest unknown `
      + `(template ${id}; its build log: GET /v1/templates/${id}).`);
    // Inside the retry window: no build started by either create.
    await Bun.sleep(200);
    expect(requests).toEqual([]);
  });
});

describe('switching Browsers on', () => {
  const enabler = { role: 'admin', userId: 'usr_zztest_admin', apiKeyId: 'key_zztest_admin' };
  const adminRouteApp = async () => {
    const { adminRoute } = await import('../api/admin');
    const app = new Hono<any>();
    app.use('*', async (c, next) => { c.set('auth', { ...enabler }); await next(); });
    app.route('/internal/admin', adminRoute);
    return app;
  };
  const putFlag = (app: Hono<any>, value: boolean) => app.request(`/internal/admin/config/${K.BROWSERS_ENABLED}`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value }),
  });

  dbTest('builds every kind, headful included, as the admin who switched them on; switching them off builds nothing', async () => {
    const app = await adminRouteApp();
    try {
      expect((await putFlag(app, false)).status).toBe(200);
      await Bun.sleep(200);
      expect(requests).toEqual([]);

      expect((await putFlag(app, true)).status).toBe(200);
      await waitBuilds(2);
      expect(builtNames()).toEqual([NAMES.headful, NAMES.headless].sort());
      // The build runs as that admin, so its template.build audit row names them; the internal
      // admin credential carries no org, so the operator org is the one it builds in.
      for (const b of builds) {
        expect(b.auth).toMatchObject({ role: 'admin', userId: enabler.userId, apiKeyId: enabler.apiKeyId, orgId: expect.any(String) });
      }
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
    await buildBrowserTemplates(admin);
    expect(requests).toEqual([]);
  });
});
