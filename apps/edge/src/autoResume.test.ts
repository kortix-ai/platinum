// The edge's auto-resume, driven against a fake control plane with a fake
// clock. Both claims below were only comments (and later source pins) while
// they failed live on dev, 2026-09-05.
import { test, expect, spyOn } from 'bun:test';
import { makeAutoResume, parseResumeMs, DEFAULT_RESUME_MS, REFUSED_COOLDOWN_MS, RESUME_HOLDS_MAX, type ResumeRoute } from './autoResume';

const stopped: ResumeRoute = { fullId: 'sbx_A', internalIp: null, ports: [8080], orgId: 'org', state: 'stopped', deleted: false, exposures: {} };

function harness(script: { resume: number; resumeBody?: unknown; poll: Array<number | { running: true } | { deleted: true } | { state: string }> }, resumeMs = 30_000) {
  const calls: string[] = []; const logs: string[] = []; let t = 0; let pollIdx = 0;
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const u = String(url);
    if (new URL(u).pathname.endsWith('/resume')) {
      calls.push('POST resume');
      return new Response(script.resumeBody === undefined ? null : JSON.stringify(script.resumeBody), { status: script.resume });
    }
    calls.push('GET state');
    const step = script.poll[Math.min(pollIdx++, script.poll.length - 1)];
    if (typeof step === 'number') return new Response('{}', { status: step });
    if ('state' in step) return Response.json({ id: 'sbx_A', state: step.state, internal_ip: null, exposed_ports: [8080], org_id: 'org', metadata: {} });
    if ('deleted' in step) return Response.json({ id: 'sbx_A', state: 'stopped', internal_ip: null, exposed_ports: [8080], org_id: 'org', metadata: {}, deleted_at: '2026-09-05T13:00:00Z' });
    return Response.json({ id: 'sbx_A', state: 'running', internal_ip: '10.42.1.9', exposed_ports: [8080], org_id: 'org', metadata: {} });
  }) as unknown as typeof fetch;
  const woke: string[] = [];
  const ar = makeAutoResume({
    cpBase: 'http://cp', cpToken: 't', resumeMs, pollMs: 500, fetchImpl,
    now: () => t, sleep: async (ms) => { t += ms; }, log: (l) => logs.push(l), onRunning: (id) => woke.push(id),
  });
  return { ar, calls, logs, woke, clock: () => t, advance: (ms: number) => { t += ms; } };
}

test('a REFUSED resume (403) ends the wake at once — no state polls, no 30 s wait', async () => {
  const h = harness({ resume: 403, poll: [200] });
  const r = await h.ar.wakeIfNeeded('a', stopped);
  expect(r).toBeNull();
  expect(h.calls).toEqual(['POST resume']);
  expect(h.clock()).toBe(0);
  expect(h.logs.some((l) => l.includes('refused (403)'))).toBe(true);
});

test('402 (out of credits), 404 and 429 (org pool full) are refusals too; 409 and 500 are not — the poll still runs for them', async () => {
  for (const status of [402, 404, 429]) {
    const h = harness({ resume: status, poll: [200] });
    await h.ar.wakeIfNeeded('a', stopped);
    expect(h.calls, String(status)).toEqual(['POST resume']);
  }
  for (const status of [409, 500]) {
    const h = harness({ resume: status, poll: [{ running: true }] });
    const r = await h.ar.wakeIfNeeded('a', stopped);
    expect(r?.state, String(status)).toBe('running');
  }
});

test('a poll the control plane REFUSES is logged once per status, not once per tick, and the wake gives up at the deadline', async () => {
  const h = harness({ resume: 200, poll: [403] });
  const r = await h.ar.wakeIfNeeded('a', stopped);
  expect(r).toBeNull();
  const polls = h.calls.filter((c) => c === 'GET state').length;
  expect(polls).toBeGreaterThanOrEqual(59);            // 30 s / 500 ms
  const pollLogs = h.logs.filter((l) => l.includes('state poll → 403'));
  expect(pollLogs.length).toBe(1);                      // said ONCE for 60 refused ticks
  expect(h.logs.some((l) => l.includes('did not reach running within 30000ms'))).toBe(true);
  expect(h.clock()).toBeGreaterThanOrEqual(30_000);
});

test('a status CHANGE is logged again (403 then 500 → two lines), and a 200 clears the memory', async () => {
  const h = harness({ resume: 200, poll: [403, 403, 500, 500, { running: true }] });
  const r = await h.ar.wakeIfNeeded('a', stopped);
  expect(r?.internalIp).toBe('10.42.1.9');
  expect(h.logs.filter((l) => l.includes('state poll → 403')).length).toBe(1);
  expect(h.logs.filter((l) => l.includes('state poll → 500')).length).toBe(1);
});

test('the wake returns the running route as soon as the poll sees running + an internal ip, and tells the caller to drop its cache', async () => {
  const h = harness({ resume: 200, poll: [404, 404, { running: true }] });
  const r = await h.ar.wakeIfNeeded('short', stopped);
  expect(r?.state).toBe('running');
  expect(r?.internalIp).toBe('10.42.1.9');
  expect(h.woke).toEqual(['short']);
  expect(h.clock()).toBe(1000);                          // two refused ticks, then running
});

test('a running route needs no wake; dead states are not resumed or polled; concurrent wakes of one sandbox share one resume', async () => {
  const h = harness({ resume: 200, poll: [{ running: true }] });
  expect(await h.ar.wakeIfNeeded('a', { ...stopped, state: 'running', internalIp: '10.0.0.1' })).toMatchObject({ state: 'running' });
  for (const dead of ['failed-start', 'failed-provision', 'lost', 'deleted']) {
    expect(await h.ar.wakeIfNeeded('a', { ...stopped, state: dead })).toMatchObject({ state: dead });
  }
  expect(h.calls).toEqual([]);
  const [x, y] = await Promise.all([h.ar.wakeIfNeeded('a', stopped), h.ar.wakeIfNeeded('a', stopped)]);
  expect(x?.state).toBe('running'); expect(y?.state).toBe('running');
  expect(h.calls.filter((c) => c === 'POST resume').length).toBe(1);
});

test('AUTO_RESUME_MS: a typo means the default, never NaN — a NaN deadline would end every wake after zero polls', async () => {
  expect(parseResumeMs(undefined)).toBe(DEFAULT_RESUME_MS);
  for (const bad of ['', ' ', '30s', 'abc', '-5', '0', 'NaN']) expect(parseResumeMs(bad), bad).toBe(DEFAULT_RESUME_MS);
  expect(parseResumeMs('45000')).toBe(45_000);
  expect(parseResumeMs('1500.9')).toBe(1500);
  // The hazard, shown: a NaN deadline (what parseInt of a typo gives) polls ZERO times.
  const nan = harness({ resume: 200, poll: [403] }, NaN);
  await nan.ar.wakeIfNeeded('a', stopped);
  expect(nan.calls.filter((c) => c === 'GET state').length).toBe(0);
  // With the parsed value of the same typo the wake polls to the 30 s deadline.
  const ok = harness({ resume: 200, poll: [403] }, parseResumeMs('30s'));
  await ok.ar.wakeIfNeeded('a', stopped);
  expect(ok.calls.filter((c) => c === 'GET state').length).toBeGreaterThanOrEqual(59);
});

test('a sandbox deleted while its wake is in flight ends the wake on the first poll that says so — not 60 ticks later', async () => {
  // The control plane soft-deletes: the row answers 200 with deleted_at set.
  // Without the early return the poll runs to the 30 s deadline for a box that
  // will never come back, holding the client's request the whole time.
  const h = harness({ resume: 200, poll: [403, { deleted: true }] });
  const r = await h.ar.wakeIfNeeded('a', stopped);
  expect(r?.deleted).toBe(true);
  expect(h.calls.filter((c) => c === 'GET state').length).toBe(2);   // one refused tick, then the deleted row — and stop
  expect(h.clock()).toBeLessThan(2_000);
  expect(h.logs.some((l) => l.includes('did not reach running'))).toBe(false);
  expect(h.woke).toEqual([]);                                         // nothing to drop from a cache: it never ran
});

test('an owner who turned auto_resume off is never woken — no /resume POST, no poll', async () => {
  const h = harness({ resume: 200, poll: [{ running: true }] });
  const r = await h.ar.wakeIfNeeded('a', { ...stopped, autoResume: false });
  expect(r?.state).toBe('stopped');
  expect(h.calls).toEqual([]);
});

test('the post-wake poll carries the owner\'s auto_resume setting through', async () => {
  const h = harness({ resume: 200, poll: [{ running: true }] });
  const r = await h.ar.wakeIfNeeded('a', stopped);
  expect(r?.autoResume).toBe(true);
});

test('a box already coming up is joined — polled until running, never sent a second /resume', async () => {
  for (const state of ['starting', 'resuming', 'provisioning', 'unarchiving', 'migrating']) {
    const h = harness({ resume: 200, poll: [{ state }, { running: true }] });
    const r = await h.ar.wakeIfNeeded('a', { ...stopped, state });
    expect(r?.state, state).toBe('running');
    expect(h.calls, state).toEqual(['GET state', 'GET state']);
  }
});

test('a box stopping (its idle stop) is waited out, then resumed — not refused', async () => {
  const h = harness({ resume: 200, poll: [{ state: 'stopping' }, { state: 'stopped' }, { running: true }] });
  const r = await h.ar.wakeIfNeeded('a', { ...stopped, state: 'stopping' });
  expect(r?.state).toBe('running');
  expect(h.calls).toEqual(['GET state', 'GET state', 'POST resume', 'GET state']);
});

test('a resume that ends failed-start or lost ends the wake on that poll — not 30 s later', async () => {
  for (const dead of ['failed-start', 'lost']) {
    const h = harness({ resume: 200, poll: [{ state: 'starting' }, { state: dead }] });
    const r = await h.ar.wakeIfNeeded('a', stopped);
    expect(r?.state, dead).toBe(dead);
    expect(h.calls.filter((c) => c === 'GET state').length, dead).toBe(2);
    expect(h.clock(), dead).toBeLessThan(2_000);
  }
});

test('a refused wake holds for the cooldown: repeat requests do not POST /resume again until it passes', async () => {
  // Before: every request for a stopped preview whose wake was refused cost one POST /resume (and two log lines).
  const h = harness({ resume: 402, poll: [200] });
  for (let i = 0; i < 50; i++) expect(await h.ar.wakeIfNeeded('a', stopped)).toBeNull();
  expect(h.calls).toEqual(['POST resume']);
  expect(h.logs.filter((l) => l.includes('refused (402)')).length).toBe(1);
  // Another sandbox is not held by it.
  await h.ar.wakeIfNeeded('b', { ...stopped, fullId: 'sbx_B' });
  expect(h.calls.length).toBe(2);
  h.advance(REFUSED_COOLDOWN_MS);
  await h.ar.wakeIfNeeded('a', stopped);
  expect(h.calls.length).toBe(3);   // asked again once the cooldown passed (a top-up takes effect)
});

test("currentRoute (staleRoute.ts's question): the sandbox now, `gone` on a 404, null for any other refusal or no answer, bounded", async () => {
  const signals: Array<AbortSignal | undefined> = [];
  const answer = (status: number, body: unknown = {}) => makeAutoResume({
    cpBase: 'http://cp', cpToken: 't', resumeMs: 1_000, log: () => {},
    fetchImpl: (async (_url: string, init?: RequestInit) => { signals.push(init?.signal ?? undefined); return Response.json(body, { status }); }) as unknown as typeof fetch,
  });
  const row = { id: 'sbx_A', state: 'stopping', internal_ip: '10.42.1.9', exposed_ports: [8080], org_id: 'org', metadata: {}, auto_resume: false };
  expect(await answer(200, row).currentRoute('sbx_A')).toEqual({
    fullId: 'sbx_A', internalIp: '10.42.1.9', ports: [8080], orgId: 'org', state: 'stopping', deleted: false, exposures: {}, autoResume: false,
  });
  expect(await answer(404).currentRoute('sbx_A')).toBe('gone');
  for (const status of [401, 403, 500, 503]) expect(await answer(status).currentRoute('sbx_A')).toBeNull();
  const down = makeAutoResume({ cpBase: 'http://cp', cpToken: 't', resumeMs: 1_000, log: () => {},
    fetchImpl: (async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch });
  expect(await down.currentRoute('sbx_A')).toBeNull();
  // Every question carries a deadline; the wake's own poll is unchanged.
  expect(signals.every((s) => s instanceof AbortSignal)).toBe(true);
  signals.length = 0;
  await answer(200, row).routeViaCP('sbx_A');
  expect(signals).toEqual([undefined]);
});

test('409 sandbox_deleting (the browsers expiry sweep is deleting the box) ends the wake and holds the cooldown; 409 in_progress still polls', async () => {
  const h = harness({ resume: 409, resumeBody: { error: 'being deleted', code: 'sandbox_deleting' }, poll: [{ running: true }] });
  expect(await h.ar.wakeIfNeeded('a', stopped)).toBeNull();
  expect(h.calls).toEqual(['POST resume']);
  expect(h.clock()).toBe(0);
  expect(h.logs.some((l) => l.includes('refused (409 sandbox_deleting)'))).toBe(true);
  expect(await h.ar.wakeIfNeeded('a', stopped)).toBeNull();   // within the cooldown: no second POST
  expect(h.calls).toEqual(['POST resume']);
  const busy = harness({ resume: 409, resumeBody: { error: 'resume already in progress', code: 'in_progress' }, poll: [{ running: true }] });
  expect((await busy.ar.wakeIfNeeded('a', stopped))?.state).toBe('running');
});

// ── how soon a wake is noticed, and what it asks of the control plane ──────

/**
 * A control plane whose sandbox runs `wakeMs` after its /resume was taken: the
 * claim and the queueing take 100 ms, a read 20 ms. A held /resume answers as
 * the real one does (api/sandboxes.ts waitedLifecycleResponse): 200 once it
 * runs, 202 when its time is up. Time is virtual, and several wakes share it.
 */
function controlPlane(wakeMs: number, resumeMs = 30_000, silent = (_what: 'resume' | 'read') => false) {
  let t = 0; let open = 0;
  const due: Array<{ at: number; go: () => void }> = [];
  const sleep = (ms: number) => new Promise<void>((go) => { due.push({ at: t + ms, go }); });
  const calls = { resume: 0, held: 0, get: 0 };
  const runsAt = new Map<string, number>();
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const u = new URL(String(url)); const id = u.pathname.split('/')[3]!;
    const never = () => new Promise<Response>((_, cut) => init!.signal!.addEventListener('abort', () => cut(new Error('cut'))));
    if (!u.pathname.endsWith('/resume')) {
      calls.get++;
      if (silent('read')) return never();
      await sleep(20);
      const up = t >= (runsAt.get(id) ?? Infinity);
      return Response.json({ id, state: up ? 'running' : 'starting', internal_ip: up ? '10.42.1.9' : null, exposed_ports: [8080], org_id: 'org', metadata: {} });
    }
    calls.resume++;
    open++;
    runsAt.set(id, t + wakeMs);
    if (silent('resume')) return never().finally(() => { open--; });
    await sleep(100);
    const hold = u.searchParams.get('wait_for_state') === 'running' ? Number(u.searchParams.get('wait_timeout_ms')) : 0;
    if (hold) { calls.held++; await sleep(Math.min(hold, Math.max(0, runsAt.get(id)! - t))); }
    open--;
    const up = t >= runsAt.get(id)!;
    return Response.json(up ? { id, state: 'running' } : { id, state: 'starting', ...(hold ? { wait_timed_out: true } : {}) }, { status: hold && !up ? 202 : 200 });
  }) as unknown as typeof fetch;
  const ar = makeAutoResume({ cpBase: 'http://cp', cpToken: 't', resumeMs, fetchImpl, now: () => t, sleep, log: () => {} });
  /** Run the virtual clock until `work` is done. */
  const run = async <T>(work: Promise<T>): Promise<T> => {
    let over = false; const settled = work.finally(() => { over = true; });
    for (;;) {
      await new Promise<void>((r) => setImmediate(r)); // everything that can go on now does
      if (over) return settled;
      due.sort((a, b) => a.at - b.at);
      const next = due.shift();
      if (!next) throw new Error('nothing left to wait for');
      t = Math.max(t, next.at); next.go();
    }
  };
  const box = (id: string): ResumeRoute => ({ ...stopped, fullId: id });
  // The limits a request is given, in virtual time.
  const limit = (ms: number) => { const c = new AbortController(); void sleep(ms).then(() => c.abort()); return c.signal; };
  return { ar, calls, run, box, limit, clock: () => t, open: () => open };
}

test('a wake is noticed as the VM comes up, for fewer requests; one that takes long is polled as before', async () => {
  const seen: Record<string, { late: number; worst: number; requests: number }> = {};
  for (const [name, from] of [['1 s', 1_000], ['5 s', 5_000], ['29 s', 29_000]] as const) {
    let late = 0, worst = 0, requests = 0; const n = 20;
    for (let i = 0; i < n; i++) {
      const wake = from + i * 26; // every place between two polls
      const cp = controlPlane(wake);
      expect((await cp.run(cp.ar.wakeIfNeeded('a', cp.box('sbx_A'))))?.state).toBe('running');
      late += cp.clock() - wake; worst = Math.max(worst, cp.clock() - wake); requests = Math.max(requests, cp.calls.resume + cp.calls.get);
    }
    seen[name] = { late: Math.round(late / n), worst, requests };
  }
  const never = controlPlane(Infinity);
  expect(await never.run(never.ar.wakeIfNeeded('a', never.box('sbx_A')))).toBeNull();
  console.log('noticed after (ms, mean and worst) and requests:', JSON.stringify(seen), 'never:', never.clock(), 'ms,', never.calls.resume + never.calls.get, 'requests');
  expect(seen['1 s']).toEqual({ late: 20, worst: 20, requests: 2 });
  expect(seen['5 s']).toEqual({ late: 20, worst: 20, requests: 2 });
  expect(seen['29 s']!.worst).toBeLessThanOrEqual(560);
  // One that never comes up is given up on when it was, after fewer requests.
  expect(never.clock()).toBeGreaterThanOrEqual(30_000);
  expect(never.clock()).toBeLessThan(30_700);
  expect(never.calls.resume).toBe(1);
  expect(never.calls.get).toBeLessThan(45);
});

test('a hundred visitors of one sleeping sandbox cause one /resume and one read', async () => {
  const cp = controlPlane(1_300);
  const all = await cp.run(Promise.all(Array.from({ length: 100 }, () => cp.ar.wakeIfNeeded('a', cp.box('sbx_A')))));
  expect(all.every((r) => r?.state === 'running')).toBe(true);
  expect(cp.calls).toEqual({ resume: 1, held: 1, get: 1 });
});

test('when many sandboxes wake at once, only a few requests are held and the others are polled; the holds are given back', async () => {
  const cp = controlPlane(3_000);
  const wake = (n: number, tag: string) => Promise.all(Array.from({ length: n }, (_, i) => cp.ar.wakeIfNeeded(`${tag}${i}`, cp.box(`sbx_${tag}${i}`))));
  expect((await cp.run(wake(200, 'a'))).every((r) => r?.state === 'running')).toBe(true);
  expect(cp.calls.resume).toBe(200);
  expect(cp.calls.held).toBe(RESUME_HOLDS_MAX);
  await cp.run(wake(RESUME_HOLDS_MAX, 'b'));
  expect(cp.calls.held).toBe(2 * RESUME_HOLDS_MAX);
});

test('a control plane that never answers a /resume keeps neither the visitor nor a place', async () => {
  let silent = true;
  const cp = controlPlane(2_000, 30_000, (what) => silent && what === 'resume');
  const timeout = spyOn(AbortSignal, 'timeout').mockImplementation(cp.limit);
  try {
    // One more than there are places: it is not held, and is cut sooner.
    const all = Array.from({ length: RESUME_HOLDS_MAX + 1 }, async (_, i) => ({ r: await cp.ar.wakeIfNeeded(`a${i}`, cp.box(`sbx_a${i}`)), at: cp.clock() }));
    const woke = await cp.run(Promise.all(all));
    expect(woke.every((w) => w.r?.state === 'running')).toBe(true);
    expect(woke.map((w) => w.at)).toEqual([...Array(RESUME_HOLDS_MAX).fill(13_020), 10_020]);
    expect(cp.open()).toBe(0);
    // Every place is there again.
    silent = false;
    await cp.run(Promise.all(Array.from({ length: RESUME_HOLDS_MAX }, (_, i) => cp.ar.wakeIfNeeded(`b${i}`, cp.box(`sbx_b${i}`)))));
    expect(cp.calls.held).toBe(RESUME_HOLDS_MAX);
    // A restore from the archive takes no place, and its time is its own.
    timeout.mockClear();
    await cp.run(cp.ar.wakeIfNeeded('c', { ...cp.box('sbx_c'), state: 'archived' }));
    expect(cp.calls.held).toBe(RESUME_HOLDS_MAX);
    expect(timeout.mock.calls[0]).toEqual([60_000]);
    // Silent to every question: given up on, a little after the time a wake may take.
    const gone = controlPlane(2_000, 30_000, () => true);
    timeout.mockImplementation(gone.limit);
    expect(await gone.run(gone.ar.wakeIfNeeded('d', gone.box('sbx_d')))).toBeNull();
    expect(gone.clock()).toBeLessThanOrEqual(39_000);
  } finally { timeout.mockRestore(); }
});

test('the time a wake may take holds whatever the /resume does: held, cut off, or a restore from the archive that goes on', async () => {
  const wait = async (answer: () => Response, takes: number, resumeMs = 30_000, state = 'stopped') => {
    let t = 0; let gets = 0;
    const ar = makeAutoResume({ cpBase: 'http://cp', cpToken: 't', resumeMs, now: () => t, sleep: async (ms) => { t += ms; }, log: () => {},
      fetchImpl: (async (url: string) => {
        if (new URL(String(url)).pathname.endsWith('/resume')) { t += takes; return answer(); }
        gets++;
        return Response.json({ id: 'sbx_A', state: 'starting' });
      }) as unknown as typeof fetch });
    expect(await ar.wakeIfNeeded('a', { ...stopped, state })).toBeNull();
    return { t, gets };
  };
  expect((await wait(() => Response.json({ state: 'starting', wait_timed_out: true }, { status: 202 }), 10_000)).t).toBe(30_000);
  expect((await wait(() => { throw new Error('socket closed'); }, 4_000)).t).toBe(30_000);
  // Its 45 s were spent on the restore: the VM has its whole time still.
  expect((await wait(() => Response.json({ state: 'unarchiving', command_id: 'cmd_1' }, { status: 202 }), 45_000, 30_000, 'archived')).t).toBe(75_000);
  // A limit shorter than a hold: held that long, then one look.
  expect(await wait(() => Response.json({ state: 'starting', wait_timed_out: true }, { status: 202 }), 2_000, 2_000)).toEqual({ t: 2_500, gets: 1 });
});
