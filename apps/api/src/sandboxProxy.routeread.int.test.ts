// The preview route lookup reads metadata.exposures, not the whole metadata.
//
// lookupRoute stands in front of every proxied preview request (1 s cache per
// sandbox). It used only `metadata.exposures` but selected the whole object:
// prod 2026-11-05, ~0.9 KB of a sandbox's metadata (heartbeat samples, agent
// readiness, its records) per lookup against ~0.1 KB of exposures. It now
// selects `{ exposures }` and reads it the same way, so every verdict is the one
// the whole object gave.
//
// Real Postgres, the real resolver; the statement is read from the pool's own
// registry (test/statementLog.ts).

import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from './test/factories';
import { statementsRunBy } from './test/statementLog';
import { ulid } from 'ulid';

process.env.PT_SBX_DOMAIN = 'sbx.test';
const { resolveSandboxWebSocketUpgrade } = await import('./sandboxProxy');
const { mintHmacToken } = await import('./hmac');

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', TPL = '';
const SBXS: string[] = [];

async function box(metadata: unknown, ports: number[] = [8080]): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: HOST }, { id: `sbx_${ulid()}`, state: 'running' });
  SBXS.push(id);
  await pg!`UPDATE sandboxes SET metadata = ${metadata === null ? null : pg!.json(metadata as any)}, exposed_ports = ${pg!.json(ports)},
            internal_ip = '10.42.9.9' WHERE id = ${id}`;
  return id;
}
const request = (id: string, port: number, query = '') => {
  const host = `${port}-${id.slice(4).toLowerCase()}.sbx.test`;
  return new Request(`http://${host}/${query}`, { headers: { host } });
};
const verdictOf = async (req: Request) => {
  const r = await resolveSandboxWebSocketUpgrade(req);
  if (r.kind === 'upgrade') return 'upgrade';
  return `${r.response.status} ${(await r.response.text()).match(/(token-required|bad-token|port-not-exposed|no-such-sandbox)/)?.[1] ?? '?'}`;
};
const NOISE = { res: { cpuPct: 1, at: new Date().toISOString() }, agent: { ready: true, note: 'n'.repeat(3000) } };

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  TPL = await makeTemplate(pg);
});
afterAll(async () => {
  if (!pg) return;
  try {
    for (const id of SBXS) {
      await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`.catch(() => {});
      await pg`DELETE FROM sandboxes WHERE id = ${id}`;
    }
    await pg`DELETE FROM templates WHERE id = ${TPL}`;
    await pg`DELETE FROM hosts WHERE id = ${HOST}`;
    await cleanupOrg(pg, ORG);
  } finally {
    await pg.end();
  }
});

dbTest('the route lookup selects metadata.exposures alone', async () => {
  const id = await box({ ...NOISE, exposures: { '8080': { public: true, has_token: false, generation: 0 } } });
  const sent = await statementsRunBy(() => verdictOf(request(id, 8080)));
  const lookup = sent.filter((s) => s.includes('FROM sandboxes s') && s.includes('LEFT JOIN hosts h'));
  expect(lookup).toHaveLength(1);
  expect(lookup[0]).toContain(`jsonb_build_object('exposures', s.metadata->'exposures') AS metadata`);
  expect(lookup[0]).not.toMatch(/s\.metadata AS metadata/);
});

dbTest('every verdict is the one the whole metadata gave', async () => {
  // Public port: no token needed.
  expect(await verdictOf(request(await box({ ...NOISE, exposures: { '8080': { public: true, has_token: false, generation: 0 } } }), 8080))).toBe('upgrade');
  // Private port: a token is required, a valid one upgrades, one of a revoked generation does not.
  const priv = { ...NOISE, exposures: { '8080': { public: false, has_token: true, generation: 2 } } };
  expect(await verdictOf(request(await box(priv), 8080))).toBe('404 token-required');
  const p2 = await box(priv);
  expect(await verdictOf(request(p2, 8080, '?t=' + await mintHmacToken(p2, 8080, 600, 2)))).toBe('upgrade');
  const p3 = await box(priv);
  expect(await verdictOf(request(p3, 8080, '?t=' + await mintHmacToken(p3, 8080, 600, 1)))).toBe('404 bad-token');
  // A port not in exposed_ports is refused whatever the exposures say.
  expect(await verdictOf(request(await box(priv), 9090))).toBe('404 port-not-exposed');
  // No exposures key, a null one, no metadata at all: read as {} exactly as before.
  for (const md of [NOISE, { ...NOISE, exposures: null }, null]) {
    const id = await box(md);
    const before = await pg!`SELECT (COALESCE(metadata->'exposures', 'null'::jsonb)) AS e FROM sandboxes WHERE id = ${id}`;
    expect(before[0]!.e ?? null).toBeNull();
    expect(await verdictOf(request(id, 8080))).toBe('404 token-required');
  }
});
