// The docs search box (app/api/search/route.ts → lib/search-rank.ts). The page orders below are prod's
// /api/search answers on 2026-11-16, cut to a few rows each: the page named for the query came 2nd-10th.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { rankSearch, rankedSearchGET, type SearchItem } from '../lib/search-rank';

let n = 0;
const page = (url: string, title: string): SearchItem => ({ id: url, type: 'page', content: title, url });
const row = (url: string, content: string): SearchItem => ({ id: `r${n++}`, type: 'text', content, url });
const pages = (xs: SearchItem[]) => xs.filter((x) => x.type === 'page').map((x) => x.url);

const SNAPSHOT = [
  page('/docs/sdk/typescript', 'TypeScript SDK'), row('/docs/sdk/typescript#lifecycle', '`restore({ <mark>snapshot</mark>Id? })`'),
  page('/docs/sdk/python', 'Python SDK'), row('/docs/sdk/python#snapshots', '`<mark>snapshot</mark>_id`'),
  page('/docs/self-hosting/architecture/storage', 'Storage'),
  page('/docs/billing', 'Billing'),
  page('/docs/api/sandboxes/getV1SandboxesIdSnapshots', 'GET /v1/sandboxes/{id}/<mark>snapshots</mark>'),
  page('/docs/snapshots', '<mark>Snapshots</mark> & persistence'), row('/docs/snapshots#fork', 'A <mark>snapshot</mark> is the saved disk'),
  page('/docs/cli', 'CLI'),
];

test('"snapshot" leads with Snapshots & persistence (10th on prod), and keeps its own rows under it', () => {
  const out = rankSearch('snapshot', SNAPSHOT);
  assert.deepEqual(pages(out), ['/docs/snapshots', '/docs/sdk/typescript', '/docs/sdk/python',
    '/docs/self-hosting/architecture/storage', '/docs/billing', '/docs/api/sandboxes/getV1SandboxesIdSnapshots', '/docs/cli']);
  assert.equal(out[1].content, 'A <mark>snapshot</mark> is the saved disk', 'the row follows its page');
  assert.equal(out.length, SNAPSHOT.length, 'nothing dropped or added');
});

test('an API reference page is never moved up: its title is its route', () => {
  const out = rankSearch('snapshots', SNAPSHOT);
  assert.equal(pages(out)[0], '/docs/snapshots');
  assert.ok(pages(out).indexOf('/docs/api/sandboxes/getV1SandboxesIdSnapshots') > 1);
});

test('"billing" leads with Billing, not CLI and Audit log', () => {
  const items = [page('/docs/cli', 'CLI'), page('/docs/audit', 'Audit log'), page('/docs/billing', '<mark>Billing</mark>'),
    page('/docs/inference', 'AI Gateway')];
  assert.deepEqual(pages(rankSearch('billing', items)), ['/docs/billing', '/docs/cli', '/docs/audit', '/docs/inference']);
});

test('a query word matches the title word it begins, and a plural its singular', () => {
  const keys = [page('/docs/audit', 'Audit log'), page('/docs/api-keys', 'API keys & auth'), page('/docs/sdk/python', 'Python SDK')];
  assert.equal(pages(rankSearch('api key', keys))[0], '/docs/api-keys');
  const hooks = [page('/docs/billing', 'Billing'), page('/docs/webhooks', '<mark>Webhooks</mark>')];
  assert.equal(pages(rankSearch('webhook', hooks))[0], '/docs/webhooks');
  const procs = [page('/docs/billing', 'Billing'), page('/docs/processes', 'Managed processes')];
  assert.equal(pages(rankSearch('processes', procs))[0], '/docs/processes');
});

test('every query word must be in the title; otherwise the index order stands', () => {
  const items = [page('/docs/audit', 'Audit log'), page('/docs/sandboxes', 'Sandboxes'), page('/docs/snapshots', 'Snapshots & persistence')];
  assert.deepEqual(rankSearch('fork a sandbox', items), items, '"fork" is in no title');
  assert.deepEqual(rankSearch('expose', items), items);
  assert.deepEqual(rankSearch('a', items), items, 'one-letter words are not matched');
});

test('the title the query covers most leads: Sandboxes before Develop inside a sandbox', () => {
  const items = [page('/docs/terminal', 'Terminal & SSH'), page('/docs/dev-sandbox', 'Develop inside a sandbox'),
    page('/docs/self-hosting/sandbox-hosts', 'Sandbox hosts'), page('/docs/sandboxes', 'Sandboxes')];
  assert.deepEqual(pages(rankSearch('sandbox', items)),
    ['/docs/sandboxes', '/docs/self-hosting/sandbox-hosts', '/docs/dev-sandbox', '/docs/terminal']);
});

test('the route answers ranked JSON, and passes an empty query or an error through untouched', async () => {
  const base = async () => Response.json(SNAPSHOT);
  const GET = rankedSearchGET(base);
  const ranked = await (await GET(new Request('https://x.test/api/search?query=snapshot'))).json();
  assert.equal(ranked[0].url, '/docs/snapshots');
  const empty = Response.json([]);
  assert.equal(await rankedSearchGET(async () => empty)(new Request('https://x.test/api/search')), empty);
  const failed = new Response('boom', { status: 500 });
  assert.equal(await rankedSearchGET(async () => failed)(new Request('https://x.test/api/search?query=x')), failed);
});

test('app/api/search/route.ts serves the ranked GET', () => {
  const src = readFileSync(resolve(import.meta.dirname, '../app/api/search/route.ts'), 'utf8');
  assert.match(src, /export const GET = rankedSearchGET\(createFromSource\(source\)\.GET\)/);
});
