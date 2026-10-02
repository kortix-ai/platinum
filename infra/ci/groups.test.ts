import { expect, test } from 'bun:test';
import { ConcurrencyGroups, type GroupRun } from './groups.ts';

type Fake = GroupRun & { name: string; started: boolean; superseded: boolean; finish: () => void; deployingNow: boolean };

function fake(name: string, event: string, opts: { group?: string | null; cancelInProgress?: boolean } = {}): Fake {
  let finish!: () => void;
  const done = new Promise<void>(r => { finish = r; });
  const run: Fake = {
    name, event, started: false, superseded: false, deployingNow: false, finish: () => finish(),
    group: opts.group === undefined ? 'repo|pipeline-refs/heads/main' : opts.group,
    cancelInProgress: opts.cancelInProgress ?? false,
    abort: new AbortController(),
    deploying: () => run.deployingNow,
    start: () => { run.started = true; return done; },
    supersede: async () => { run.superseded = true; },
  };
  // A run that is stopped finishes, as runUnit does when its signal aborts.
  run.abort.signal.addEventListener('abort', () => finish(), { once: true });
  return run;
}

const tick = () => new Promise(r => setTimeout(r, 0));

test('a newer push stops an older push that is still checking, then runs', async () => {
  const g = new ConcurrencyGroups();
  const older = fake('5046755d', 'push');
  const newer = fake('d1153acd', 'push');
  g.admit(older);
  expect(older.started).toBe(true);
  g.admit(newer);
  expect(older.abort.signal.aborted).toBe(true);
  await tick();
  expect(newer.started).toBe(true);
});

test('a push that has begun deploying is never stopped: the newer push waits for it', async () => {
  const g = new ConcurrencyGroups();
  const deploying = fake('deploying', 'push');
  const newer = fake('newer', 'push');
  g.admit(deploying);
  deploying.deployingNow = true;
  g.admit(newer);
  expect(deploying.abort.signal.aborted).toBe(false);
  await tick();
  expect(newer.started).toBe(false);
  deploying.finish();
  await tick();
  expect(newer.started).toBe(true);
});

test('a dispatch is never stopped or replaced by a push', async () => {
  const g = new ConcurrencyGroups();
  const dispatch = fake('dispatched deploy', 'workflow_dispatch');
  const push1 = fake('push1', 'push');
  g.admit(dispatch);
  g.admit(push1);
  expect(dispatch.abort.signal.aborted).toBe(false);

  // A waiting dispatch keeps its place too.
  const g2 = new ConcurrencyGroups();
  const running = fake('running', 'push');
  running.deployingNow = true;
  const waitingDispatch = fake('waiting dispatch', 'workflow_dispatch');
  const laterPush = fake('later push', 'push');
  g2.admit(running);
  g2.admit(waitingDispatch);
  g2.admit(laterPush);
  expect(waitingDispatch.superseded).toBe(false);
  expect(running.abort.signal.aborted).toBe(false);
  running.finish();
  await tick();
  expect(waitingDispatch.started).toBe(true);
  expect(laterPush.started).toBe(false);
  waitingDispatch.finish();
  await tick();
  expect(laterPush.started).toBe(true);
});

test('a running push is not stopped by a dispatch; the dispatch waits', async () => {
  const g = new ConcurrencyGroups();
  const push = fake('push', 'push');
  const dispatch = fake('dispatch', 'workflow_dispatch');
  g.admit(push);
  g.admit(dispatch);
  expect(push.abort.signal.aborted).toBe(false);
  push.finish();
  await tick();
  expect(dispatch.started).toBe(true);
});

test('a newer push replaces a waiting push, as GitHub replaces the waiting run', async () => {
  const g = new ConcurrencyGroups();
  const running = fake('running', 'push');
  running.deployingNow = true;
  const waiting = fake('waiting', 'push');
  const newest = fake('newest', 'push');
  g.admit(running);
  g.admit(waiting);
  g.admit(newest);
  expect(waiting.superseded).toBe(true);
  running.finish();
  await tick();
  expect(waiting.started).toBe(false);
  expect(newest.started).toBe(true);
});

test('cancel-in-progress (PR checks) stops the running run and replaces the waiting one', async () => {
  const g = new ConcurrencyGroups();
  const a = fake('a', 'pull_request', { group: 'repo|checks-refs/pull/1/head', cancelInProgress: true });
  const b = fake('b', 'pull_request', { group: 'repo|checks-refs/pull/1/head', cancelInProgress: true });
  const c = fake('c', 'pull_request', { group: 'repo|checks-refs/pull/1/head', cancelInProgress: true });
  g.admit(a);
  g.admit(b);
  expect(a.abort.signal.aborted).toBe(true);
  g.admit(c);
  expect(b.superseded).toBe(true);
  await tick();
  expect(c.started).toBe(true);
});

test('runs without a group start immediately and groups are independent', () => {
  const g = new ConcurrencyGroups();
  const free = fake('free', 'push', { group: null });
  g.admit(free);
  expect(free.started).toBe(true);
  const main = fake('main', 'push');
  const staging = fake('staging', 'push', { group: 'repo|pipeline-refs/heads/staging' });
  g.admit(main);
  g.admit(staging);
  expect(main.abort.signal.aborted).toBe(false);
  expect(staging.started).toBe(true);
});
