// The control plane's half of cross-VM peering, against a real database.
//
// peerGroups.test.ts proves the POLICY (a pure function over rows).
// peerGroups.wire.test.ts proves the SHAPE the agent parses.
// This proves the QUERY — that the rows the policy is handed are the right ones,
// which is the part neither of the others can see and the part a schema change
// would break silently.
//
// A wrong query here does not error. It returns fewer groups, or none, and the
// agent then withdraws peer elements it should have kept: guest-to-guest traffic
// goes back to being dropped, ensembles stop forming, and the only symptom is a
// durability property quietly ceasing to hold.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeTemplate, makeHost, makeOrg, makeSandbox, cleanupOrg } from './test/factories';
import { peerGroupsForHost, resetPeerGroupCache, PEER_GROUP_CACHE_MS } from './peerGroups';

let pg: ReturnType<typeof postgres> | null = null;
let orgA = '', orgB = '', tplId = '', hostA = '', hostB = '';

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgA = await makeOrg(pg);
  orgB = await makeOrg(pg);
  tplId = await makeTemplate(pg);
  hostA = await makeHost(pg, { state: 'ready' });
  hostB = await makeHost(pg, { state: 'ready' });
});

afterAll(async () => {
  if (!pg) return;
  for (const o of [orgA, orgB]) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${o})`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${o}`;
  }
  await pg`DELETE FROM templates WHERE id = ${tplId}`;
  await pg`DELETE FROM hosts WHERE id IN (${hostA}, ${hostB})`;
  for (const o of [orgA, orgB]) await cleanupOrg(pg, o);
  await pg.end();
});

/** A sandbox with an explicit runtime — the factory only writes the default. */
async function cell(o: {
  orgId: string; hostId: string | null; state?: string; runtime?: string; deleted?: boolean; worker?: string;
}): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: o.orgId, templateId: tplId, hostId: o.hostId },
    { state: o.state ?? 'running' });
  await pg!`UPDATE sandboxes SET runtime = ${o.runtime ?? 'cell'}, worker = ${o.worker ?? null} WHERE id = ${id}`;
  if (o.deleted) await pg!`UPDATE sandboxes SET deleted_at = now() WHERE id = ${id}`;
  return id;
}

const groups = async (hostId: string) => { resetPeerGroupCache(); return peerGroupsForHost(hostId); };

dbTest('two running cells of one org on one host become one group', async () => {
  const a = await cell({ orgId: orgA, hostId: hostA });
  const b = await cell({ orgId: orgA, hostId: hostA });
  const g = await groups(hostA);
  expect(g.length).toBe(1);
  expect(g[0].id).toBe(orgA);
  expect(g[0].sandboxes.sort()).toEqual([a, b].sort());
});

// A stopping cell is handing its cells off to its peers: it keeps its peering
// until the host reports it stopped. Dropping it at 'stopping' withdrew the
// peering as the handoff began, and the handoff sat out celld's 15 s
// no-progress window (Dev 2026-11-15).
dbTest('a stopping cell stays in its group until it has stopped', async () => {
  const org = await makeOrg(pg!);
  const host = await makeHost(pg!, { state: 'ready' });
  try {
    const running = await cell({ orgId: org, hostId: host, worker: 'shop' });
    const stopping = await cell({ orgId: org, hostId: host, worker: 'shop', state: 'stopping' });
    const g = await groups(host);
    expect(g.length, JSON.stringify(g)).toBe(1);
    expect(g[0].sandboxes.sort()).toEqual([running, stopping].sort());
    await pg!`UPDATE sandboxes SET state = 'stopped' WHERE id = ${stopping}`;
    expect(await groups(host), 'stopped: the lone running cell authorises nothing').toEqual([]);
  } finally {
    await pg!`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`.catch(() => {});
    await pg!`DELETE FROM sandboxes WHERE org_id = ${org}`.catch(() => {});
    await pg!`DELETE FROM hosts WHERE id = ${host}`.catch(() => {});
    await cleanupOrg(pg!, org).catch(() => {});
  }
});

dbTest('the query filters on all four predicates, and each one alone excludes', async () => {
  // Baseline: a real pair, so every case below is "the pair plus one that must
  // not join it" rather than "nothing happened".
  const a = await cell({ orgId: orgB, hostId: hostB });
  const b = await cell({ orgId: orgB, hostId: hostB });

  const excluded = [
    await cell({ orgId: orgB, hostId: hostB, state: 'stopped' }),   // not running
    await cell({ orgId: orgB, hostId: hostB, deleted: true }),      // deleted
    await cell({ orgId: orgB, hostId: hostB, runtime: 'microvm' }), // not a cell
    await cell({ orgId: orgB, hostId: hostA }),                     // another host
    await cell({ orgId: orgA, hostId: hostB }),                     // another org
    await cell({ orgId: orgB, hostId: hostB, worker: 'other' }),    // another Worker's fleet
  ];

  const g = await groups(hostB);
  const forB = g.find((x) => x.id === orgB);
  expect(forB, 'the real pair must still form a group').toBeTruthy();
  expect(forB!.sandboxes.sort()).toEqual([a, b].sort());
  for (const id of excluded) {
    expect(forB!.sandboxes, `${id} must not be in the group`).not.toContain(id);
  }
  // The other org's single cell on this host authorises nothing, so it must not
  // reach the wire as a group of one.
  expect(g.map((x) => x.id)).not.toContain(orgA);
});

dbTest('a host with no cells gets an empty answer, not a group of everything', async () => {
  const emptyHost = await makeHost(pg!, { state: 'ready' });
  try {
    expect(await groups(emptyHost)).toEqual([]);
  } finally {
    await pg!`DELETE FROM hosts WHERE id = ${emptyHost}`;
  }
});

dbTest('the fleet-wide read is CACHED — one query serves every host that beats', async () => {
  // The heartbeat runs every 5s per host, and the precedent next door
  // (warmCandidates) became 52% of all DB time by being uncached. This asserts
  // the cache is real: a row inserted after the first read must not appear until
  // it expires.
  resetPeerGroupCache();
  const before = await peerGroupsForHost(hostA);
  const extra = await cell({ orgId: orgA, hostId: hostA });
  const after = await peerGroupsForHost(hostA);
  expect(after).toEqual(before);
  expect(PEER_GROUP_CACHE_MS).toBeGreaterThan(0);
  // …and the very next uncached read does see it, so the cache is a delay and
  // not a black hole.
  resetPeerGroupCache();
  const fresh = await peerGroupsForHost(hostA);
  expect(fresh[0].sandboxes).toContain(extra);
});

dbTest('staleness can only delay a GRANT — a stopped peer is gone on the next read', async () => {
  // The agent withdraws a torn-down TAP's peer elements inline, so the cache
  // never holds a hole open. This checks the CP side of that claim: once the row
  // stops being running, the next uncached read drops it.
  const a = await cell({ orgId: orgA, hostId: hostA });
  const b = await cell({ orgId: orgA, hostId: hostA });
  let g = await groups(hostA);
  expect(g[0].sandboxes).toContain(a);
  await pg!`UPDATE sandboxes SET state = 'stopped' WHERE id IN (${a}, ${b})`;
  g = await groups(hostA);
  const forA = g.find((x) => x.id === orgA);
  if (forA) {
    expect(forA.sandboxes).not.toContain(a);
    expect(forA.sandboxes).not.toContain(b);
  }
});

dbTest('the query reads the worker: one org, two Workers, two groups', async () => {
  // What peerGroups.test.ts proves of the policy only holds if the row carries
  // the column — a SELECT without it groups every cell under the org root.
  const host = await makeHost(pg!, { state: 'ready' });
  try {
    const s1 = await cell({ orgId: orgA, hostId: host, worker: 'shop' });
    const s2 = await cell({ orgId: orgA, hostId: host, worker: 'shop' });
    const b1 = await cell({ orgId: orgA, hostId: host, worker: 'blog' });
    const b2 = await cell({ orgId: orgA, hostId: host, worker: 'blog' });
    const g = await groups(host);
    expect(g.map((x) => x.id)).toEqual([`${orgA}/workers/blog`, `${orgA}/workers/shop`]);
    expect(g[0].sandboxes.sort()).toEqual([b1, b2].sort());
    expect(g[1].sandboxes.sort()).toEqual([s1, s2].sort());
  } finally {
    await pg!`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE host_id = ${host})`;
    await pg!`DELETE FROM sandboxes WHERE host_id = ${host}`;
    await pg!`DELETE FROM hosts WHERE id = ${host}`;
  }
});
