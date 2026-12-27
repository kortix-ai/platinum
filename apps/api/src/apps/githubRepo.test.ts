// What the App asks of GitHub about one repository: which token it is sent with, and how fast.
// GitHub is stood in for at fetch. Run: bun test src/apps/githubRepo.test.ts
import { afterAll, beforeEach, expect, setSystemTime, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';

process.env.GITHUB_APP_ID = '4242';
process.env.GITHUB_APP_PRIVATE_KEY = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
const { GitHubWait, callRepo, repoToken } = await import('./github');
const { GitHubError } = await import('../github/client');

type Asked = { at: number; method: string; path: string; token: string };
let asked: Asked[] = [], made: { installation: number; body: any; token: string }[] = [], mints = 0;
/** What GitHub answers a call about a repository, and one for a token; null = as it should. */
let refuse: (a: Asked) => Response | null = () => null, refuseToken: (body: any) => Response | null = () => null;
/** When GitHub answers a call about a repository; null = at once. */
let slow: (a: Asked) => Promise<unknown> | null = () => null;
const real = globalThis.fetch;
globalThis.fetch = (async (to: any, init: any = {}) => {
  init.signal?.throwIfAborted();
  const path = new URL(String(to)).pathname, mint = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path);
  if (mint) {
    mints++;
    const body = JSON.parse(init.body), no = refuseToken(body);
    if (no) return no;
    const token = `t${made.length + 1}`;
    made.push({ installation: Number(mint[1]), body, token });
    return Response.json({ token, expires_at: new Date(Date.now() + 3_600_000).toISOString() }, { status: 201 });
  }
  const a = { at: performance.now(), method: init.method, path, token: new Headers(init.headers).get('authorization')!.replace('Bearer ', '') };
  asked.push(a);
  await slow(a);
  return refuse(a) ?? Response.json({ ok: true });
}) as unknown as typeof fetch;
afterAll(() => { globalThis.fetch = real; setSystemTime(); });

let n = 0;
/** An installation no test has used: what is remembered is per installation. */
const repo = () => ({ repositoryId: 700, installationId: ++n });
beforeEach(() => { asked = []; made = []; mints = 0; refuse = () => null; refuseToken = () => null; slow = () => null; setSystemTime(); });
const no = (status: number, message: string, headers: Record<string, string> = {}) => Response.json({ message }, { status, headers });
const thrown = (p: Promise<unknown>): Promise<any> => p.then(() => null, (e) => e);
const write = (r: ReturnType<typeof repo>, sha = 'abc', signal?: AbortSignal) => callRepo(r, 'status', `statuses/${sha}`, { method: 'POST', body: { state: 'success' }, signal });
const read = (r: ReturnType<typeof repo>) => callRepo(r, 'status', 'commits/abc/statuses');
const until = async (what: () => boolean) => { while (!what()) await Bun.sleep(1); };
const written = () => asked.filter((a) => a.method === 'POST').map((a) => a.path.split('/').at(-1));

test('a token can do one thing in one repository, and is never used for another', async () => {
  const r = repo(), other = { ...r, repositoryId: 701 }, elsewhere = { ...r, installationId: repo().installationId };
  const clone = await repoToken(r, 'clone');
  await write(r);
  await callRepo(r, 'comment', 'issues/7/comments');
  await callRepo(other, 'comment', 'issues/7/comments');
  await callRepo(elsewhere, 'comment', 'issues/7/comments');
  await callRepo(r, 'comment', 'issues/8/comments');
  await callRepo(r, 'pull', 'pulls/7');
  expect(await repoToken(r, 'clone')).toBe(clone);
  expect(made.map((m) => [m.token, m.installation, m.body])).toEqual([
    ['t1', r.installationId, { repository_ids: [700], permissions: { contents: 'read' } }],
    ['t2', r.installationId, { repository_ids: [700], permissions: { statuses: 'write' } }],
    ['t3', r.installationId, { repository_ids: [700], permissions: { pull_requests: 'write' } }],
    ['t4', r.installationId, { repository_ids: [701], permissions: { pull_requests: 'write' } }],
    ['t5', elsewhere.installationId, { repository_ids: [700], permissions: { pull_requests: 'write' } }],
    ['t6', r.installationId, { repository_ids: [700], permissions: { pull_requests: 'read' } }],
  ]);
  expect(asked.map((a) => [a.method, a.path, a.token])).toEqual([
    ['POST', '/repositories/700/statuses/abc', 't2'], ['GET', '/repositories/700/issues/7/comments', 't3'],
    ['GET', '/repositories/701/issues/7/comments', 't4'], ['GET', '/repositories/700/issues/7/comments', 't5'],
    ['GET', '/repositories/700/issues/8/comments', 't3'], ['GET', '/repositories/700/pulls/7', 't6'],
  ]);
});

test('asked for at once a token is made once; one that is refused, revoked or nearly over is made again', async () => {
  const r = repo();
  refuseToken = () => no(500, 'no');
  expect((await Promise.all([thrown(repoToken(r, 'clone')), thrown(repoToken(r, 'clone'))])).map((e) => e.status)).toEqual([500, 500]);
  refuseToken = () => null;
  expect(await Promise.all([repoToken(r, 'clone'), repoToken(r, 'clone'), repoToken(r, 'clone')])).toEqual(['t1', 't1', 't1']);

  refuse = (a) => (a.token === 't1' ? no(401, 'Bad credentials') : null);
  expect((await thrown(callRepo(r, 'clone', 'contents'))).status).toBe(401);
  expect(await callRepo(r, 'clone', 'contents')).toEqual({ ok: true });
  expect(asked.map((a) => a.token)).toEqual(['t1', 't2']);

  setSystemTime(new Date(Date.now() + 56 * 60_000));
  expect(await repoToken(r, 'clone')).toBe('t3');
});

test('two writes of one installation are a second apart; reads and other installations do not wait for them', async () => {
  const r = repo(), other = repo();
  await Promise.all([write(r), write(r), read(r), write(other)]);
  const of = (method: string, token: string) => asked.filter((a) => a.method === method && a.token === token).map((a) => a.at);
  const [first, second] = of('POST', made.find((m) => m.installation === r.installationId)!.token);
  expect(second! - first!).toBeGreaterThanOrEqual(990);
  for (const at of [of('GET', made.find((m) => m.installation === r.installationId)!.token)[0]!, of('POST', made.find((m) => m.installation === other.installationId)!.token)[0]!]) {
    expect(at - first!).toBeLessThan(500);
  }
});

test('GitHub says when to go on: until then nothing is sent for that installation, and then it is', async () => {
  const r = repo(), other = repo();
  refuse = () => no(403, 'You have exceeded a secondary rate limit', { 'retry-after': '90' });
  const e = await thrown(write(r));
  expect(e).toBeInstanceOf(GitHubWait);
  expect(Math.round((e.until - Date.now()) / 1000)).toBe(90);
  refuse = () => null;
  const sent = asked.length;
  expect((await thrown(read(r))).until).toBe(e.until);
  expect(await thrown(repoToken(r, 'comment'))).toBeInstanceOf(GitHubWait);
  expect(asked).toHaveLength(sent);
  await read(other);
  setSystemTime(new Date(e.until + 1));
  expect(await read(r)).toEqual({ ok: true });

  // Its hour is used up.
  const reset = Math.floor(Date.now() / 1000) + 1200;
  refuse = () => no(403, 'API rate limit exceeded', { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) });
  expect(Math.abs((await thrown(read(r))).until - reset * 1000)).toBeLessThan(1000);
});

test('when it does not say, the wait is a minute and doubles; refused together counts once, and an answer starts it over', async () => {
  const r = repo();
  const minutes = async (...calls: number[]) => {
    const es = await Promise.all(calls.map(() => thrown(read(r))));
    const wait = Math.max(...es.map((e) => e.until)) - Date.now();
    setSystemTime(new Date(Date.now() + wait + 1));
    return Math.round(wait / 60_000);
  };
  refuse = () => no(429, 'slow down');
  expect([await minutes(1, 2, 3), await minutes(1), await minutes(1)]).toEqual([1, 2, 4]);
  refuse = () => null;
  await read(r);
  refuse = () => no(403, 'You have exceeded a secondary rate limit');
  expect(await minutes(1)).toBe(1);
});

test('what holds a write back is said at once: it does not get in line first', async () => {
  const r = repo();
  let answer!: () => void;
  const answered = new Promise<void>((done) => { answer = done; });
  slow = (a) => (a.method === 'POST' ? answered : null);
  const before = write(r); // GitHub has yet to answer it
  await until(() => asked.length === 1);
  refuse = (a) => (a.method === 'GET' ? no(403, 'You have exceeded a secondary rate limit', { 'retry-after': '90' }) : null);
  const { until: at } = await thrown(read(r));
  const from = performance.now(), e = await Promise.race([thrown(write(r)), Bun.sleep(700)]);
  expect([e instanceof GitHubWait, e?.until]).toEqual([true, at]);
  expect(performance.now() - from).toBeLessThan(500);
  answer();
  expect(await before).toEqual({ ok: true });
});

test('a write that is cancelled while it waits is never sent, and the one behind it has its turn', async () => {
  const r = repo(), stop = new AbortController(), from = performance.now();
  const first = write(r, '1'), second = thrown(write(r, '2', stop.signal)), third = write(r, '3');
  await first;
  stop.abort(new Error('no longer wanted'));
  expect((await second).message).toBe('no longer wanted');
  expect(performance.now() - from).toBeLessThan(500);
  await third;
  expect(written()).toEqual(['1', '3']);
  expect(asked[1]!.at - asked[0]!.at).toBeLessThan(1500);
});

test('a write is sent with the token there is when its turn comes, not the one there was when it began to wait', async () => {
  const r = repo();
  refuse = (a) => (a.token === 't1' ? no(401, 'Bad credentials') : null);
  const [first, second] = await Promise.all([thrown(write(r)), write(r)]);
  expect([first.status, second]).toEqual([401, { ok: true }]);
  expect(asked.map((a) => a.token)).toEqual(['t1', 't2']);
});

test('a write waits for the answer to the one before it; was that to wait, it is told so too and not sent', async () => {
  const r = repo();
  let answer!: () => void;
  const answered = new Promise<void>((done) => { answer = done; });
  slow = () => answered;
  refuse = () => no(429, 'slow down', { 'retry-after': '60' });
  const all = Promise.all(['1', '2', '3', '4'].map((sha) => thrown(write(r, sha))));
  await Bun.sleep(1200);
  expect(written()).toEqual(['1']);
  answer();
  const from = performance.now();
  for (const e of await all) expect(e).toBeInstanceOf(GitHubWait);
  expect(performance.now() - from).toBeLessThan(500);
  expect(written()).toEqual(['1']);
});

test('no more than 30 writes are in line for an installation; reads are not in it', async () => {
  const r = repo(), stop = new AbortController();
  const line = Array.from({ length: 30 }, () => thrown(write(r, 'abc', stop.signal)));
  const e = await thrown(write(r));
  expect(e).toBeInstanceOf(GitHubWait);
  expect(Math.round((e.until - Date.now()) / 1000)).toBe(30);
  expect(await read(r)).toEqual({ ok: true });
  expect(await write(repo())).toEqual({ ok: true });
  stop.abort();
  await Promise.all(line);
  expect(await write(r)).toEqual({ ok: true });
});

test('what the App may not do is not asked again for ten minutes; its other purposes and other installations go on', async () => {
  const r = repo(), comments = (x: ReturnType<typeof repo>) => callRepo(x, 'comment', 'issues/7/comments');
  refuse = () => no(403, 'Resource not accessible by integration', { 'x-ratelimit-remaining': '4999' });
  const e = await thrown(comments(r));
  expect(e).toBeInstanceOf(GitHubError);
  expect([e instanceof GitHubWait, e.status, e.message]).toEqual([false, 403, 'GitHub 403: Resource not accessible by integration']);
  refuse = () => null;
  const sent = [asked.length, mints];
  expect(await thrown(comments(r))).toBe(e);
  expect(await thrown(comments({ ...r, repositoryId: 701 }))).toBe(e);
  expect([asked.length, mints]).toEqual(sent);
  expect([await write(r), await comments(repo())]).toEqual([{ ok: true }, { ok: true }]);
  setSystemTime(new Date(Date.now() + 10 * 60_000 + 1));
  expect(await comments(r)).toEqual({ ok: true });
});

test('one its owner has not approved is refused with the token, and as long; one repository it was not given holds back no other', async () => {
  const r = repo(), other = repo();
  refuseToken = () => no(422, 'The permissions requested are not granted to this installation.');
  const e = await thrown(write(r));
  expect([e.status, await thrown(write(r)), mints]).toEqual([422, e, 1]);
  expect((await thrown(callRepo(r, 'comment', 'issues/7/comments'))).status).toBe(422);
  expect(mints).toBe(2);

  refuseToken = (body) => (body.repository_ids[0] === 701 ? no(422, 'There is at least one repository that does not exist or is not accessible to the parent installation.') : null);
  expect((await thrown(write({ ...other, repositoryId: 701 }))).status).toBe(422);
  expect(await write(other)).toEqual({ ok: true });
});
