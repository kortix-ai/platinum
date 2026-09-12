// Auto-created sandboxes must actually self-delete.
//
// The leak these tests pin: every box this server creates carried
// `type: 'ephemeral'` and no auto_delete_days. `type` is not a server field
// (removed by migration 0019; the create schema drops unknown keys silently, so
// it 200s and changes nothing), and the server's default delete window is 0 =
// NEVER. So the box archived after a week and then sat in the org forever while
// the tool descriptions told the model it self-deleted.
//
// Both assertions below fail against that code: the payload carried a `type`
// key and no auto_delete_days at all.

import { describe, it, expect } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { connectServer, callTool, routeMock, type Route } from './helpers.js';
import {
  DefaultSandboxManager, DEFAULT_TAG, EPHEMERAL_ARCHIVE_DAYS, EPHEMERAL_DELETE_DAYS,
} from '../src/defaultSandbox.js';
import { ALL_PERMISSIONS } from '../src/server.js';

const LIST = '/v1/sandboxes';
const CREATE = '/v1/sandboxes';
const TEMPLATES = '/v1/templates';

const pt = (f: typeof fetch) => new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: f });

const noDefaults: Route = {
  method: 'GET', path: LIST,
  respond: () => ({ json: { rows: [], total: 0, has_more: false } }),
};
const readyPtBase: Route = {
  method: 'GET', path: TEMPLATES,
  respond: () => ({ json: [{ id: 'tpl_base', name: 'pt-base', state: 'ready', defaultRamMb: 512 }] }),
};
const createdOk: Route = {
  method: 'POST', path: CREATE,
  respond: () => ({ json: { id: 'sbx_new', state: 'running', host_id: 'h1' } }),
};
const getCreated: Route = {
  method: 'GET', path: '/v1/sandboxes/sbx_new',
  respond: () => ({ json: { id: 'sbx_new', name: null, state: 'running', region: null } }),
};

/** The create body the manager/tool actually put on the wire. */
function createBody(m: { calls: Array<{ method: string; path: string; body: unknown }> }): any {
  return m.calls.find((c) => c.method === 'POST' && c.path === CREATE)!.body;
}

describe('default sandbox lifecycle (leak regression)', () => {
  it('sends a non-zero auto_delete_days — the box self-deletes instead of sitting forever', async () => {
    const m = routeMock([noDefaults, readyPtBase, createdOk]);
    await new DefaultSandboxManager(pt(m.fetch)).resolve();

    const body = createBody(m);
    expect(body.auto_delete_days).toBeGreaterThan(0);
    expect(body.auto_delete_days).toBe(EPHEMERAL_DELETE_DAYS);
  });

  it('sends no `type` key — the shorthand is dead server-side and would be stripped silently', async () => {
    const m = routeMock([noDefaults, readyPtBase, createdOk]);
    await new DefaultSandboxManager(pt(m.fetch)).resolve();

    expect(createBody(m)).not.toHaveProperty('type');
  });

  it('sends the full stop → archive → delete chain, not just the stop', async () => {
    const m = routeMock([noDefaults, readyPtBase, createdOk]);
    await new DefaultSandboxManager(pt(m.fetch), { autoStopMinutes: 20 }).resolve();

    const body = createBody(m);
    expect(body.auto_stop_minutes).toBe(20);
    expect(body.auto_archive_days).toBe(EPHEMERAL_ARCHIVE_DAYS);
    expect(body.auto_delete_days).toBe(EPHEMERAL_DELETE_DAYS);
    expect(body.metadata?.[DEFAULT_TAG]).toBe(true);
  });

  // Both sweeps measure from stopped_at — the delete sweep is
  // `state='archived' AND COALESCE(stopped_at, created_at) < NOW() - N days`,
  // NOT from when the archive landed. Equal windows would delete the box on the
  // first reconciler tick after it archived, so the gap is load-bearing.
  it('keeps the delete window clear of the archive window', () => {
    expect(EPHEMERAL_ARCHIVE_DAYS).toBeGreaterThan(0);
    expect(EPHEMERAL_DELETE_DAYS).toBeGreaterThan(EPHEMERAL_ARCHIVE_DAYS);
  });

  // These constants also back the public sandbox_create tool, so they ARE the
  // ephemeral contract, not an implementation detail. docs/sandboxes.md and
  // SandboxSpec.type both publish 7d archive / 30d delete; shortening either
  // would destroy user data earlier than the documentation promises, which
  // closing the leak never required (any positive delete window closes it).
  it('matches the published ephemeral preset — 7d archive, 30d delete', () => {
    expect(EPHEMERAL_ARCHIVE_DAYS).toBe(7);
    expect(EPHEMERAL_DELETE_DAYS).toBe(30);
  });
});

// The population the fix was written for: every default box a pre-fix build
// created carries auto_delete_days = 0 on its row, `archived` is a reusable
// state, and the column is create-only server-side (PATCH /:id is rename-only,
// nothing else writes it). So adopting one again means the box whose
// description promises self-deletion still never gets deleted.
describe('discovered boxes that will never self-delete are not adopted', () => {
  const tagged = (over: Record<string, unknown>) => ({
    id: 'sbx_leaked', state: 'running', metadata: { [DEFAULT_TAG]: true },
    createdAt: '2026-07-01T00:00:00Z', ...over,
  });
  const listOf = (...rows: unknown[]): Route => ({
    method: 'GET', path: LIST,
    respond: () => ({ json: { rows, total: rows.length, has_more: false } }),
  });

  it('skips a tagged box pinned to auto_delete_days=0 and creates a fresh one', async () => {
    const m = routeMock([listOf(tagged({ autoDeleteDays: 0 })), readyPtBase, createdOk]);
    const r = await new DefaultSandboxManager(pt(m.fetch)).resolve();

    expect(r).toEqual({ id: 'sbx_new', created: true });
    expect(createBody(m).auto_delete_days).toBe(EPHEMERAL_DELETE_DAYS);
  });

  // A delete window alone is not enough: the sweep only touches `archived`
  // rows, and auto_archive_days = 0 is an explicit never-auto-archive opt-out,
  // so this box never reaches the state its own delete window waits for.
  it('skips a tagged box that can never archive, however long its delete window', async () => {
    const m = routeMock([
      listOf(tagged({ autoArchiveDays: 0, autoDeleteDays: EPHEMERAL_DELETE_DAYS })),
      readyPtBase, createdOk,
    ]);
    const r = await new DefaultSandboxManager(pt(m.fetch)).resolve();

    expect(r).toEqual({ id: 'sbx_new', created: true });
    expect(createBody(m).auto_archive_days).toBe(EPHEMERAL_ARCHIVE_DAYS);
  });

  // Fail-open is deliberate: a control plane that omits the fields entirely
  // must not make every resolve() spawn a box.
  it('still adopts a tagged box when the lifecycle fields are absent', async () => {
    const m = routeMock([listOf(tagged({}))]);
    const r = await new DefaultSandboxManager(pt(m.fetch)).resolve();

    expect(r).toEqual({ id: 'sbx_leaked', created: false });
  });

  it('leaves the leaked box alone — no delete, no stop', async () => {
    const m = routeMock([listOf(tagged({ autoDeleteDays: 0, state: 'archived' })), readyPtBase, createdOk]);
    await new DefaultSandboxManager(pt(m.fetch)).resolve();

    // It may hold work the user still wants; refusing to adopt is the whole
    // remedy. Anything destructive here would be done behind their back.
    expect(m.calls.filter((c) => c.method === 'DELETE')).toHaveLength(0);
    expect(m.countPath('POST', '/stop')).toBe(0);
  });

  it('find() reports no default rather than handing back the leaked box', async () => {
    // fs tools reuse-only through find(); if it disagreed with resolve() the
    // agent would read and write one box while its commands ran in another.
    const m = routeMock([listOf(tagged({ autoDeleteDays: 0 }))]);
    expect(await new DefaultSandboxManager(pt(m.fetch)).find()).toBeUndefined();
  });

  it('still adopts a box that carries a real delete window', async () => {
    const m = routeMock([
      listOf(tagged({ autoDeleteDays: EPHEMERAL_DELETE_DAYS })),
      { method: 'POST', path: CREATE, respond: () => ({ json: { id: 'SHOULD_NOT_HAPPEN', state: 'running' } }) },
    ]);
    const r = await new DefaultSandboxManager(pt(m.fetch)).resolve();

    expect(r).toEqual({ id: 'sbx_leaked', created: false });
    expect(m.count('POST', CREATE)).toBe(0);
  });

  it('adopts when the field is absent — an API that omits it must not trigger a spawn loop', async () => {
    const m = routeMock([
      listOf(tagged({})),
      { method: 'POST', path: CREATE, respond: () => ({ json: { id: 'SHOULD_NOT_HAPPEN', state: 'running' } }) },
    ]);
    const r = await new DefaultSandboxManager(pt(m.fetch)).resolve();

    expect(r).toEqual({ id: 'sbx_leaked', created: false });
    expect(m.count('POST', CREATE)).toBe(0);
  });

  it('applies the same gate to the cached hint, not just the cold scan', async () => {
    // The hint skips the list entirely, so a box whose timers were changed
    // after we adopted it would otherwise stay adopted for the process's life.
    const m = routeMock([
      noDefaults, readyPtBase, createdOk,
      { method: 'GET', path: '/v1/sandboxes/sbx_new',
        respond: () => ({ json: { id: 'sbx_new', state: 'running', metadata: { [DEFAULT_TAG]: true }, autoDeleteDays: 0 } }) },
    ]);
    const mgr = new DefaultSandboxManager(pt(m.fetch));
    await mgr.resolve();                       // seeds the hint with sbx_new
    expect(m.count('POST', CREATE)).toBe(1);

    await mgr.resolve();                       // hint GET now says delete=0
    expect(m.count('GET', '/v1/sandboxes/sbx_new')).toBe(1);   // hint was checked
    expect(m.count('POST', CREATE)).toBe(2);                   // and refused
  });
});

describe('sandbox_create lifecycle (type shorthand is expanded client-side)', () => {
  it("type='ephemeral' puts real day counts on the wire and no `type` key", async () => {
    const m = routeMock([createdOk, getCreated]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ALL_PERMISSIONS });
    const res = await callTool(client, 'sandbox_create', { template: 'pt-base', type: 'ephemeral' });
    expect(res.isError).toBeFalsy();

    const body = createBody(m);
    expect(body).not.toHaveProperty('type');
    expect(body.auto_archive_days).toBe(EPHEMERAL_ARCHIVE_DAYS);
    expect(body.auto_delete_days).toBe(EPHEMERAL_DELETE_DAYS);
    await close();
  });

  it("defaults to ephemeral when the model omits type", async () => {
    const m = routeMock([createdOk, getCreated]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ALL_PERMISSIONS });
    await callTool(client, 'sandbox_create', { template: 'pt-base' });

    expect(createBody(m).auto_delete_days).toBe(EPHEMERAL_DELETE_DAYS);
    await close();
  });

  it("type='persistent' pins auto_delete_days to 0 and leaves archiving to org retention", async () => {
    const m = routeMock([createdOk, getCreated]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ALL_PERMISSIONS });
    await callTool(client, 'sandbox_create', { template: 'pt-base', type: 'persistent' });

    const body = createBody(m);
    expect(body).not.toHaveProperty('type');
    expect(body.auto_delete_days).toBe(0);
    // Deliberately unset: an archive is a resumable S3 offload, not the
    // destruction 'persistent' promises to prevent, and pinning it to 0 would
    // hold local host disk on a box nobody is using.
    expect(body.auto_archive_days).toBeUndefined();
    await close();
  });

  it('reports a lifecycle the box will actually follow', async () => {
    const m = routeMock([createdOk, getCreated]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ALL_PERMISSIONS });

    const eph = await callTool(client, 'sandbox_create', { template: 'pt-base', type: 'ephemeral' });
    expect(eph.text).toContain(`self-deletes ${EPHEMERAL_DELETE_DAYS}d`);
    expect(eph.text).not.toContain('~30d');   // the old string promised a delete nothing performed

    const per = await callTool(client, 'sandbox_create', { template: 'pt-base', type: 'persistent' });
    expect(per.text).toContain('never auto-deletes');
    expect(per.text).toContain('archives');   // persistent boxes DO still archive
    await close();
  });

  it('does not claim an idle stop when auto_stop_minutes disables it', async () => {
    const m = routeMock([createdOk, getCreated]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ALL_PERMISSIONS });
    const res = await callTool(client, 'sandbox_create', { template: 'pt-base', auto_stop_minutes: 0 });

    expect(res.text).not.toContain('auto-stops after 0m');
    expect(res.text).toContain('auto-stop disabled');
    await close();
  });
});

describe('agent-facing lifecycle descriptions match the code', () => {
  // The invariant, stated as the model reads it: a description that promises
  // self-deletion must NAME the window, and that window must be the number the
  // create actually puts on the wire. Both halves fail against the pre-fix
  // strings — "later self-deletes" / "then self-deletes" named no window at
  // all, and nothing sent one.
  it('quotes a delete window the create actually sends', async () => {
    const m = routeMock([noDefaults, readyPtBase, createdOk]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ALL_PERMISSIONS });
    const { tools } = await client.listTools();

    const promises = tools.filter((t) => /self-delete/.test(t.description ?? ''));
    expect(promises.length).toBeGreaterThan(0);   // the strings exist to be checked

    const quoted = promises.map((t) => {
      const hit = /self-deletes? (\d+)\s?(?:d\b|days\b)/.exec(t.description!);
      if (!hit) throw new Error(`${t.name} promises self-deletion without naming a window: ${t.description}`);
      return { tool: t.name, days: Number(hit[1]) };
    });

    await new DefaultSandboxManager(pt(m.fetch)).resolve();
    const sent = createBody(m).auto_delete_days;
    for (const q of quoted) expect([q.tool, q.days]).toEqual([q.tool, sent]);
    await close();
  });
});

describe('idle-stop phrasing (auto_stop_minutes = 0)', () => {
  // buildServer is a public export, so opts.autoStopMinutes reaches the tool
  // DESCRIPTIONS even though the shipped binary never sets it. 0 disables the
  // idle stop server-side; "~0 min idle" is the same untrue agent-facing string
  // the day counts were fixed for.
  it('never tells the model a box stops after 0 minutes', async () => {
    const m = routeMock([noDefaults]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ALL_PERMISSIONS, autoStopMinutes: 0 });
    const { tools } = await client.listTools();

    // Anchored on a non-digit so a legitimate "30 minutes" elsewhere is not
    // read as "0 minutes".
    for (const t of tools) {
      expect(t.description ?? '').not.toMatch(/(?:^|[^\d])~?0\s?(?:m|min|minutes)\b/);
    }
    const run = tools.find((t) => t.name === 'run_command')!;
    expect(run.description).toContain('auto-stop disabled');
    await close();
  });

  it('says the same thing in the auto-created note', async () => {
    const m = routeMock([
      noDefaults, readyPtBase, createdOk,
      { method: 'POST', path: /^\/v1\/sandboxes\/[^/]+\/exec$/,
        respond: () => ({ json: { result: { stdout: 'hi', stderr: '', exit_code: 0 } } }) },
    ]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ALL_PERMISSIONS, autoStopMinutes: 0 });
    const res = await callTool(client, 'run_command', { command: 'echo hi' });

    expect(res.text).toContain('auto-created');
    expect(res.text).not.toMatch(/(?:^|[^\d])~?0\s?m idle/);
    expect(res.text).toContain('auto-stop disabled');
    await close();
  });

  it('still quotes the configured window when the idle stop is on', async () => {
    const m = routeMock([noDefaults]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ALL_PERMISSIONS, autoStopMinutes: 42 });
    const { tools } = await client.listTools();
    expect(tools.find((t) => t.name === 'run_command')!.description).toContain('~42m idle');
    await close();
  });
});
