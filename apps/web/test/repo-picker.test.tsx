// The repositories the picker holds for an account of thousands: what is asked for, when, and what stays meanwhile.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { useRepos } from '../app/dashboard/_apps/use-repos';
import { held, mount } from './apps-rig';

const repo = (n: string) => ({ full_name: n, private: true, default_branch: 'trunk', clone_url: `https://github.com/${n}.git` });
const page = (n: number) => Array.from({ length: 100 }, (_, i) => repo(`acme/r${(n - 1) * 100 + i}`));
type Ask = { path: string; signal: AbortSignal } & ReturnType<typeof held>;
type Repos = ReturnType<typeof useRepos>;

async function list(run: (now: () => Repos, asks: Ask[], use: (connection: string, picked?: string) => Promise<void>) => Promise<void>, picked = '') {
  const asks: Ask[] = [];
  let repos!: Repos;
  const api = { get: (path: string, o: any) => { const h = held(); asks.push({ path: path.replace('/v1/apps/connections/', ''), signal: o.signal, ...h }); return h.promise; } };
  const Host = ({ of, picked }: { of: string; picked: string }) => { repos = useRepos(of, picked); return null; };
  await mount(api, <Host of="gc_a" picked={picked} />, ({ show }) => run(() => repos, asks, (of, p = '') => show(<Host of={of} picked={p} />)));
}
const wait = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const type = async (r: Repos, ...typed: string[]) => { for (const t of typed) await act(async () => r.search(t)); };
const names = (r: Repos) => r.rows.map((x) => x.full_name);

test('one request shows the first page, and the end of the list asks for the next, once', async () => {
  await list(async (now, asks) => {
    assert.deepEqual([now().loaded, asks.map((a) => a.path)], [false, ['gc_a/repos']]);
    await asks[0].answer({ repos: page(1), next_cursor: '2' });
    await wait(20);
    assert.deepEqual([now().loaded, now().more, now().rows.length, asks.length], [true, true, 100, 1]);
    await act(async () => { now().onEndReached(); now().onEndReached(); });
    assert.deepEqual(asks.slice(1).map((a) => a.path), ['gc_a/repos?cursor=2']);
    await asks[1].answer({ repos: [repo('acme/r99'), ...page(2)], next_cursor: null });   // the list moved by one in between
    assert.deepEqual([now().more, names(now())], [false, [...page(1), ...page(2)].map((r) => r.full_name)]);
    await act(async () => now().onEndReached()); await type(now(), 'r1'); await wait(300);
    assert.equal(asks.length, 2, 'it is all here');
  });
});

test('typing asks once it stops, goes on until something is found, and adds it at the end', async () => {
  await list(async (now, asks) => {
    await asks[0].answer({ repos: page(1), next_cursor: '2' });
    await type(now(), 'b', 'bi', ' Billing ');
    await act(async () => now().onEndReached());
    assert.deepEqual([asks.length, now().more], [1, true]);
    await wait(300);
    assert.deepEqual(asks.slice(1).map((a) => a.path), ['gc_a/repos?q=billing']);
    await asks[1].answer({ repos: [], next_cursor: '11' });
    assert.equal(asks[2].path, 'gc_a/repos?q=billing&cursor=11');
    await asks[2].answer({ repos: [repo('acme/billing')], next_cursor: null });
    assert.deepEqual([now().more, names(now()).at(-1), now().rows.length], [false, 'acme/billing', 101]);
    await type(now(), 'billing-x'); await wait(300);
    assert.equal(asks.length, 3, 'all of a search is all of a longer one');
    await type(now(), ''); await wait(300);
    assert.deepEqual([asks.length, now().rows.length, now().more], [3, 101, true], 'what was found stays, and the list goes on from page 2');
  });
});

test('another letter and another account end the request, and a late answer changes nothing', async () => {
  await list(async (now, asks, use) => {
    await type(now(), 'x');
    assert.equal(asks[0].signal.aborted, true);
    await wait(300);
    await type(now(), 'xy');
    assert.equal(asks[1].signal.aborted, true);
    await wait(300);
    await use('gc_b');
    assert.deepEqual([asks[2].signal.aborted, asks[3].path, now().rows], [true, 'gc_b/repos', []]);
    await asks[3].answer({ repos: [repo('other/one')], next_cursor: null });
    await asks[2].answer({ repos: [repo('acme/xy')], next_cursor: null });
    await asks[0].fail(new Error('late'));
    assert.deepEqual([names(now()), now().error, now().more], [['other/one'], undefined, false]);
  });
});

test('a page that fails keeps the rows and says so, and is asked again only when the list is used', async () => {
  await list(async (now, asks) => {
    await asks[0].answer({ repos: page(1), next_cursor: '2' });
    await act(async () => now().onEndReached());
    await asks[1].fail(new Error('GitHub 503'));
    await wait(20);
    assert.deepEqual([now().error, now().rows.length, now().more, asks.length], ['GitHub 503', 100, true, 2]);
    await act(async () => now().onEndReached());
    assert.equal(asks[2].path, 'gc_a/repos?cursor=2');
    await asks[2].answer({ repos: page(2), next_cursor: null });
    assert.deepEqual([now().error, now().rows.length], [undefined, 200]);
  });
});

test('the chosen repository is first when a later page brings it, where the picker already shows it', async () => {
  await list(async (now, asks) => {
    await asks[0].answer({ repos: page(1), next_cursor: '2' });
    await act(async () => now().onEndReached());
    await asks[1].answer({ repos: page(2), next_cursor: null });
    assert.deepEqual([names(now()).slice(0, 2), now().rows.length], [['acme/r150', 'acme/r0'], 200]);
  }, 'https://github.com/acme/r150');
});
