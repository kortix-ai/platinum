// What is written down of GitHub's messages about pull requests, for whom, and how much of it at most. The route, its
// signature and the database are real; the messages have the fields that GitHub's have, and nothing asks GitHub.
// Run: bun test src/apps/previewMessages.int.test.ts
import { afterAll, afterEach, beforeAll, expect, mock, setDefaultTimeout, spyOn } from 'bun:test';
import { createHmac } from 'node:crypto';
import { Hono } from 'hono';
import { apiOnError } from '../apiOnError';
import { cleanupOrg, makeOrg } from '../test/factories';
import { DB_READY, dbTest, intPg } from '../test/integration';

setDefaultTimeout(60_000);
let home = true;
const region = { ...await import('../cpRegion') };
mock.module('../cpRegion', () => ({ ...region, isHomeRegion: () => home }));
const pg = intPg(4), SECRET = 'webhook-secret-of-this-test', REPO = 700, INSTALLATION = 90;
const { PREVIEWS } = await import('./previews');
const web = new Hono(), asked = spyOn(globalThis, 'fetch');
web.onError(apiOnError);
let acme: string, other: string, ungranted: string;

beforeAll(async () => {
  if (!DB_READY) return;
  [acme, other, ungranted] = [await makeOrg(pg), await makeOrg(pg), await makeOrg(pg)];
  const { K, __setConfigValueForTest: set } = await import('../config');
  set(K.APPS_ENABLED, true); set(K.GITHUB_WEBHOOK_SECRET, SECRET); set(K.ORG_OVERRIDES, { [acme]: { apps: true }, [other]: { apps: true } });
  web.post('/v1/apps/github/webhook', (await import('../api/apps')).handleGithubAppWebhook);
});
afterEach(async () => {
  expect(asked).not.toHaveBeenCalled();
  home = true;
  Object.assign(PREVIEWS, { rows: 1_000, allRows: 20_000 });
  if (DB_READY) for (const org of [acme, other, ungranted]) { await pg`DELETE FROM app_pull_requests WHERE org_id = ${org}`; await pg`DELETE FROM apps WHERE org_id = ${org}`; }
});
afterAll(async () => { if (DB_READY) for (const org of [acme, other, ungranted]) await cleanupOrg(pg, org); await pg.end(); });

const deliver = async (event: string, payload: object | string, secret = SECRET) => {
  const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const r = await web.request('/v1/apps/github/webhook', { method: 'POST', body: raw, headers: { 'x-github-event': event, 'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}` } });
  return { status: r.status, body: await r.json() as any };
};
type Over = { number?: number; repo?: number; installation?: number; head?: unknown; changes?: object };
/** A message about a pull request, from a branch of the repository itself unless `head` says otherwise. */
const pr = (action: string, { number = 5, repo = REPO, installation = INSTALLATION, head = { id: repo }, changes }: Over = {}) => deliver('pull_request', {
  action, number, ...(changes && { changes }), pull_request: { state: action === 'closed' ? 'closed' : 'open', title: 'x "repositories":[', head: { ref: 'feature', repo: head }, base: { ref: 'main', repo: { id: repo } } },
  repository: { id: repo, full_name: 'acme/web' }, installation: { id: installation },
});
let n = 0;
/** An app of `org` with previews turned on for the repository; what is given is written over that. */
async function app(org: string, over: { on_since?: string | null; repo?: { repositoryId: number; installationId: number } } = {}, deleted = false): Promise<string> {
  const id = `app_${process.pid}_${++n}`, previews = { on_since: '2026-12-01T00:00:00Z', on_by: null, repo: { repositoryId: REPO, installationId: INSTALLATION }, address: 'https://github.com/acme/web', connection_id: 'gc', runtime_env: {}, build_env: {}, ...over };
  await pg`INSERT INTO apps (id, org_id, slug, source, port, previews, deleted_at) VALUES (${id}, ${org}, ${id.replaceAll('_', '-')}, '{}', 80, ${pg.json(previews)}, ${deleted ? new Date() : null})`;
  return id;
}
/** Every row, by organization and number: how many messages it took, and whether it is due. */
const rows = async () => Object.fromEntries((await pg`SELECT * FROM app_pull_requests ORDER BY org_id, number`).map((r) =>
  [`${r.org_id === acme ? 'acme' : r.org_id === other ? 'other' : r.org_id} ${r.number}`, `${r.gen}${r.next_at && r.next_at <= new Date() ? ' due' : ''}${r.gone ? ' gone' : ''}`]));
/** A row as it is once the work is done. */
const row = (org: string, over: object = {}) => pg`INSERT INTO app_pull_requests ${pg({ repository_id: REPO, number: 5, org_id: org, installation_id: INSTALLATION, ...over } as any)}`;

dbTest('what can change a preview is written down, and nothing else is', async () => {
  await app(acme);
  const base = { changes: { base: { ref: { from: 'next' }, sha: { from: 'b'.repeat(40) } } } };
  // A pull request that was closed before anything else was heard of it needs no row.
  expect((await pr('closed')).body).toEqual({ ok: true, rows: 0 });
  const got: unknown[] = [];
  for (const [action, over] of [['opened'], ['synchronize'], ['closed'], ['reopened'], ['edited', base], ['opened']] as [string, Over?][]) got.push([action, (await pr(action, over)).body, await rows()]);
  expect(got).toEqual(['opened', 'synchronize', 'closed', 'reopened', 'edited', 'opened'].map((a, i) => [a, { ok: true, rows: 1 }, { 'acme 5': `${i + 1} due` }]));
  // A title, a label, a draft that is ready: the commit and where it goes are as they were.
  for (const [action, over] of [['edited', { changes: { title: { from: 'y' } } }], ['edited', {}], ['labeled', {}], ['converted_to_draft', {}], ['ready_for_review', {}], ['enqueued', {}]] as const) {
    expect([action, (await pr(action, over)).body]).toEqual([action, { ok: true, ignored: 'pull_request' }]);
  }
  expect(await rows()).toEqual({ 'acme 5': '6 due' });
  // Nothing of what it said is kept: whoever does the work asks.
  expect((await pg`SELECT installation_id, done_gen, lease_token, said, said_at, apps, comment, attempts, event_at > now() - interval '1 minute' AS heard FROM app_pull_requests`).map((r) => ({ ...r })))
    .toEqual([{ installation_id: '90', done_gen: 0, lease_token: null, said: null, said_at: null, apps: {}, comment: null, attempts: 0, heard: true }]);
});

dbTest('a fork gets no row, and neither does a branch from nobody knows where', async () => {
  await app(acme);
  for (const head of [{ id: 701 }, null, {}, { id: String(REPO) }]) expect((await pr('opened', { head })).body).toEqual({ ok: true, rows: 0 });
  // One that is there takes every message: its repository can be gone by the time it is closed.
  await row(acme, { gen: 3 });
  expect((await pr('closed', { head: null })).body).toEqual({ ok: true, rows: 1 });
  expect(await rows()).toEqual({ 'acme 5': '4 due' });
});

dbTest('a row for each organization that has previews on for the repository, through that installation', async () => {
  // Twice in one organization: one row.
  await app(acme); await app(acme); await app(other);
  await app(ungranted);
  expect((await pr('opened')).body).toEqual({ ok: true, rows: 2 });
  expect(await rows()).toEqual({ 'acme 5': '1 due', 'other 5': '1 due' });
  await pg`DELETE FROM apps WHERE org_id = ${acme}`;
  // Turned off, deleted, for another repository, through another installation.
  await app(acme, { on_since: null }); await app(acme, {}, true); await app(acme, { repo: { repositoryId: 701, installationId: INSTALLATION } }); await app(acme, { repo: { repositoryId: REPO, installationId: 91 } });
  expect((await pr('opened', { number: 6 })).body).toEqual({ ok: true, rows: 1 });
  // What it still has takes the message all the same, so that it is cleaned up.
  expect((await pr('synchronize')).body).toEqual({ ok: true, rows: 2 });
  expect(await rows()).toEqual({ 'acme 5': '2 due', 'other 5': '2 due', 'other 6': '1 due' });
  // Another repository's pull request with the same number is another one.
  expect((await pr('closed', { repo: 702 })).body).toEqual({ ok: true, rows: 0 });
});

dbTest('a message leaves what is known of the pull request, and who works on it, as it is', async () => {
  await app(acme);
  const said = { open: true, fork: false, base: 'main', default_branch: 'main', branch: 'feature', sha: 'a'.repeat(40) };
  const its = { gen: 7, done_gen: 7, attempts: 4, lease_token: 'a pass', lease_until: new Date(Date.now() + 60_000), said: pg.json(said), said_at: new Date(), apps: pg.json({ app_x: { preview: 'app_y' } }), comment: pg.json({ hash: 'h', at: 'then' }) };
  await row(acme, its);
  const [before] = await pg`SELECT * FROM app_pull_requests`;
  await pr('synchronize');
  const [after] = await pg`SELECT * FROM app_pull_requests`;
  expect({ ...after }).toEqual({ ...before, gen: 8, attempts: 0, event_at: expect.any(Date), next_at: expect.any(Date) });
});

dbTest('messages that come at once are all counted, on one row', async () => {
  await app(acme); await app(other);
  expect((await Promise.all(Array.from({ length: 12 }, () => pr('synchronize')))).map((r) => r.status)).toEqual(Array(12).fill(200));
  expect(await rows()).toEqual({ 'acme 5': '12 due', 'other 5': '12 due' });
});

dbTest('both limits hold when messages of two organizations come at once', async () => {
  expect(PREVIEWS).toMatchObject({ rows: 1_000, allRows: 20_000 });
  const warn = spyOn(console, 'warn').mockImplementation(() => {});
  const refused = () => warn.mock.calls.splice(0).filter(([m]) => /no room for its row in 1 organization/.test(m)).length;
  try {
    await app(acme); await app(other, { repo: { repositoryId: 800, installationId: INSTALLATION } });
    /** Eight pull requests of each, at once: how many of them have a row then. */
    const eightOfEach = async (action: string) => {
      const sent = await Promise.all(Array.from({ length: 8 }, (_, i) => [pr(action, { number: i + 1 }), pr(action, { number: i + 1, repo: 800 })]).flat());
      expect(sent.map((r) => r.status)).toEqual(Array(16).fill(200));
      return Promise.all([acme, other].map(async (org) => (await pg`SELECT 1 FROM app_pull_requests WHERE org_id = ${org}`).length));
    };
    Object.assign(PREVIEWS, { rows: 3, allRows: 100 });
    expect([await eightOfEach('opened'), refused()]).toEqual([[3, 3], 10]);
    // Those that have a row take their message, and the rest share what room there is.
    const had = Object.keys(await rows());
    Object.assign(PREVIEWS, { rows: 100, allRows: 9 });
    const [a, b] = await eightOfEach('synchronize');
    expect([a! + b!, refused()]).toEqual([9, 7]);
    const now = await rows();
    expect(Object.keys(now).map((k) => [k, now[k]])).toEqual(Object.keys(now).map((k) => [k, had.includes(k) ? '2 due' : '1 due']));
  } finally { warn.mockRestore(); }
});

/** Until a statement of the control plane waits for a lock that another transaction has. */
const waiting = async () => {
  while (!(await pg`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`).length) await Bun.sleep(20);
};

dbTest('a pull request that has a row does not wait for one that wants to begin', async () => {
  await app(acme); await row(acme, { gen: 3 });
  let late!: Promise<unknown>;
  await pg.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext('app-previews'))`;
    late = pr('opened', { number: 6 });
    await waiting();
    expect((await pr('synchronize')).body).toEqual({ ok: true, rows: 1 });
    expect(await rows()).toEqual({ 'acme 5': '4 due' });
  });
  await late;
  expect(await rows()).toEqual({ 'acme 5': '4 due', 'acme 6': '1 due' });
});

dbTest('an installation that is no more: its pull requests are due, and known to be out of reach', async () => {
  await app(acme); await app(other);
  await pr('opened'); await pr('opened', { number: 6 });
  await row(other, { number: 7, installation_id: 91 });
  for (const action of ['created', 'suspend', 'unsuspend', 'new_permissions_accepted']) expect((await deliver('installation', { action, installation: { id: INSTALLATION } })).body).toEqual({ ok: true, ignored: 'installation' });
  // It lists the repositories it had, which can be more than is kept of a message.
  const repositories = Array.from({ length: 12_000 }, (_, id) => ({ id, node_id: 'R_kgDOAAAAAA', name: `repository-${id}`, full_name: `acme/repository-${id}`, private: true }));
  const message = { action: 'deleted', installation: { id: INSTALLATION, account: { login: 'acme' }, repositories_url: 'https://api.github.com/installation/repositories' }, repositories, sender: { login: 'ada' } };
  expect(JSON.stringify(message).length).toBeGreaterThan((await import('../api/apps')).GIT_PUSH_BUFFER_BYTES);
  expect(await deliver('installation', message)).toEqual({ status: 200, body: { ok: true, rows: 4 } });
  expect(await rows()).toEqual({ 'acme 5': '2 due gone', 'acme 6': '2 due gone', 'other 5': '2 due gone', 'other 6': '2 due gone', 'other 7': '1' });

  // A message that was late does not bring it back.
  await pr('synchronize');
  // Installed again: for who turned previews on for that one, the next message does.
  await pg`UPDATE apps SET previews = jsonb_set(previews, '{repo,installationId}', '92') WHERE org_id = ${acme}`;
  await pr('synchronize', { installation: 92 });
  expect(await pg`SELECT installation_id::int, gone FROM app_pull_requests WHERE number = 5 AND org_id = ${acme}`.then((r) => ({ ...r[0] }))).toEqual({ installation_id: 92, gone: false });
  expect(await pg`SELECT installation_id::int, gone FROM app_pull_requests WHERE number = 5 AND org_id = ${other}`.then((r) => ({ ...r[0] }))).toEqual({ installation_id: 90, gone: true });
});

dbTest('what cannot be written is not answered as if it was, and can be sent again', async () => {
  await app(acme);
  await pg`ALTER TABLE app_pull_requests RENAME TO app_pull_requests_away`;
  const quiet = spyOn(console, 'error').mockImplementation(() => {});
  try { expect((await pr('opened')).status).toBeGreaterThanOrEqual(500); }
  finally { quiet.mockRestore(); await pg`ALTER TABLE app_pull_requests_away RENAME TO app_pull_requests`; }
  expect((await pr('opened')).body).toEqual({ ok: true, rows: 1 });
});

dbTest('a message that lost a row to another transaction is written after it', async () => {
  await app(acme); await app(other);
  await pr('opened');
  const quiet = spyOn(console, 'warn').mockImplementation(() => {});
  try {
    // That one holds the second row and then wants the first, which the message has: the one that waited first is ended.
    const [first, second] = [acme, other].sort();
    let sent!: ReturnType<typeof pr>;
    await pg.begin(async (tx) => {
      await tx`SELECT 1 FROM app_pull_requests WHERE org_id = ${second!} FOR UPDATE`;
      sent = pr('synchronize');
      await waiting(); await Bun.sleep(300);
      await tx`SELECT 1 FROM app_pull_requests WHERE org_id = ${first!} FOR UPDATE`;
    });
    expect((await sent).body).toEqual({ ok: true, rows: 2 });
    expect(quiet.mock.calls.flat().join()).toContain('40P01');
  } finally { quiet.mockRestore(); }
  expect(await rows()).toEqual({ 'acme 5': '2 due', 'other 5': '2 due' });
});

dbTest('nobody but GitHub is heard, and only where previews are made', async () => {
  await app(acme);
  const raw = JSON.stringify({ action: 'opened', number: 5, pull_request: { state: 'open', head: { repo: { id: REPO } } }, repository: { id: REPO }, installation: { id: INSTALLATION } });
  expect((await deliver('pull_request', raw, 'guessed')).status).toBe(401);
  // Longer than is kept, and not one that can be cut.
  expect((await deliver('pull_request', raw + ' '.repeat(1024 * 1024))).status).toBe(413);
  expect((await deliver('pull_request', 'not json')).status).toBe(400);
  expect((await deliver('pull_request', { ...JSON.parse(raw), installation: undefined })).body).toEqual({ ok: true, ignored: 'pull_request' });
  home = false;
  expect((await deliver('pull_request', raw)).body).toEqual({ ok: true, ignored: 'pull_request' });
  expect(await rows()).toEqual({});
  home = true;
  expect((await deliver('pull_request', raw)).body).toEqual({ ok: true, rows: 1 });
});
